import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runSetup } from '../../src/cli/commands/setup.js';
import { HARNESS_CONFIGS } from '../../src/domain/harness-config.js';
import {
  installGlobalAdapters,
  uninstallGlobalAdapters,
} from '../../src/install/adapters/index.js';
import { statusWarp } from '../../src/install/adapters/warp.js';
import { installConcord } from '../../src/install/index.js';
import { applyGlobalMode } from '../../src/install/global-mode.js';
import { installMcpConfigs, McpConfigParseError } from '../../src/install/mcp-config.js';
import {
  installWarpUserConfigs,
  uninstallWarpUserConfigs,
  warpAppGlobalMcpPath,
  warpCliMcpPath,
  warpProjectMcpPath,
  warpUserMcpPaths,
} from '../../src/install/warp-config.js';
import { writeFakeVersion } from '../helpers/fake-command.js';

const LASTING = (): boolean => false;

const ownedSchema = z.object({
  theme: z.string().optional(),
  mcpServers: z.object({
    concord: z.object({
      command: z.string(),
      env: z.record(z.string(), z.string()).optional(),
      disabled: z.boolean().optional(),
    }),
    notes: z.object({ command: z.string() }).optional(),
  }),
});

function home(prefix: string): {
  root: string;
  home: string;
  env: { HOME: string; USERPROFILE: string };
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, 'home');
  mkdirSync(homeDir);
  return {
    root,
    home: homeDir,
    env: { HOME: homeDir, USERPROFILE: join(root, 'profile') },
  };
}

describe('Warp MCP paths', () => {
  it('uses HOME, then USERPROFILE, for the app file on every platform', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-warp-home-'));
    const fromHome = join(root, 'home');
    const fromProfile = join(root, 'profile');
    expect(warpAppGlobalMcpPath({ HOME: fromHome, USERPROFILE: fromProfile })).toBe(
      join(fromHome, '.warp', '.mcp.json'),
    );
    expect(warpAppGlobalMcpPath({ HOME: '  ', USERPROFILE: fromProfile })).toBe(
      join(fromProfile, '.warp', '.mcp.json'),
    );
    expect(warpProjectMcpPath(root)).toBe(join(root, '.warp', '.mcp.json'));
  });

  it('writes the CLI file only where Warp publishes the path', () => {
    const { env, root } = home('concord-warp-cli-');
    const xdg = join(root, 'xdg');
    const localAppData = join(root, 'local');
    const withDirs = { ...env, XDG_CONFIG_HOME: xdg, LOCALAPPDATA: localAppData };

    expect(warpCliMcpPath(withDirs, 'darwin')).toBe(join(env.HOME, '.warp_cli', '.mcp.json'));
    expect(warpCliMcpPath(withDirs, 'linux')).toBeUndefined();
    expect(warpCliMcpPath(withDirs, 'win32')).toBeUndefined();
    expect(warpUserMcpPaths(withDirs, 'darwin')).toEqual([
      warpAppGlobalMcpPath(withDirs),
      join(env.HOME, '.warp_cli', '.mcp.json'),
    ]);
    expect(warpUserMcpPaths(withDirs, 'linux')).toEqual([warpAppGlobalMcpPath(withDirs)]);
    expect(warpUserMcpPaths(withDirs, 'win32')).toEqual([warpAppGlobalMcpPath(withDirs)]);

    installWarpUserConfigs(withDirs, 'linux', 'warp');
    expect(existsSync(warpAppGlobalMcpPath(withDirs))).toBe(true);
    expect(existsSync(xdg)).toBe(false);
    expect(existsSync(localAppData)).toBe(false);
    expect(existsSync(join(env.HOME, '.warp_cli'))).toBe(false);

    const mac = home('concord-warp-mac-');
    installWarpUserConfigs(mac.env, 'darwin', 'warp');
    expect(existsSync(warpCliMcpPath(mac.env, 'darwin') ?? '')).toBe(true);

    const win = home('concord-warp-win-');
    const winEnv = { ...win.env, LOCALAPPDATA: join(win.root, 'local') };
    installWarpUserConfigs(winEnv, 'win32', 'warp');
    expect(existsSync(join(win.root, 'local'))).toBe(false);
    expect(existsSync(warpAppGlobalMcpPath(winEnv))).toBe(true);
  });
});

describe('Warp MCP ownership', () => {
  it('is idempotent and keeps sibling servers plus owned extra fields', () => {
    const { env } = home('concord-warp-owned-');
    const path = warpAppGlobalMcpPath(env);
    mkdirSync(join(env.HOME, '.warp'), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          theme: 'dark',
          mcpServers: {
            notes: { command: 'notes' },
            concord: {
              command: 'concord-mcp',
              env: { CONCORD_AGENT_KIND: 'warp' },
              disabled: true,
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    installWarpUserConfigs(env, 'linux', 'warp');
    const first = readFileSync(path, 'utf8');
    installWarpUserConfigs(env, 'linux', 'warp');
    expect(readFileSync(path, 'utf8')).toBe(first);

    const raw: unknown = JSON.parse(first);
    const parsed = ownedSchema.parse(raw);
    expect(parsed.theme).toBe('dark');
    expect(parsed.mcpServers.notes?.command).toBe('notes');
    expect(parsed.mcpServers.concord.command).toBe('concord-mcp');
    expect(parsed.mcpServers.concord.disabled).toBe(true);
    expect(parsed.mcpServers.concord.env).toEqual({ CONCORD_AGENT_KIND: 'warp' });
  });

  it('leaves a user-owned concord entry and malformed JSON untouched', () => {
    const { env } = home('concord-warp-user-');
    const path = warpAppGlobalMcpPath(env);
    mkdirSync(join(env.HOME, '.warp'), { recursive: true });
    const custom = `${JSON.stringify(
      {
        mcpServers: {
          notes: { command: 'notes' },
          concord: { command: 'my-wrapper', args: ['concord-mcp'], env: { TOKEN: 'keep' } },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(path, custom);
    installWarpUserConfigs(env, 'linux', 'warp');
    uninstallWarpUserConfigs(env, 'linux');
    expect(readFileSync(path, 'utf8')).toBe(custom);

    const extraEnv = home('concord-warp-extra-env-');
    const extraPath = warpAppGlobalMcpPath(extraEnv.env);
    mkdirSync(join(extraEnv.env.HOME, '.warp'), { recursive: true });
    const withToken = `${JSON.stringify(
      {
        mcpServers: {
          concord: { command: 'concord-mcp', env: { CONCORD_AGENT_KIND: 'warp', TOKEN: 'keep' } },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(extraPath, withToken);
    installWarpUserConfigs(extraEnv.env, 'linux', 'warp');
    expect(readFileSync(extraPath, 'utf8')).toBe(withToken);

    const broken = home('concord-warp-bad-');
    const brokenPath = warpAppGlobalMcpPath(broken.env);
    mkdirSync(join(broken.env.HOME, '.warp'), { recursive: true });
    writeFileSync(brokenPath, '{ this is not json\n');
    expect(() => {
      installWarpUserConfigs(broken.env, 'linux', 'warp');
    }).toThrow(McpConfigParseError);
    expect(readFileSync(brokenPath, 'utf8')).toBe('{ this is not json\n');
  });

  it('registers the macOS CLI file even when the app file is malformed', () => {
    const { env } = home('concord-warp-broken-app-');
    const appPath = warpAppGlobalMcpPath(env);
    mkdirSync(join(env.HOME, '.warp'), { recursive: true });
    writeFileSync(appPath, '{ this is not json\n');
    const cli = warpCliMcpPath(env, 'darwin');
    if (cli === undefined) throw new Error('macOS CLI MCP path is documented');

    expect(() => {
      installWarpUserConfigs(env, 'darwin', 'warp');
    }).toThrow(McpConfigParseError);
    expect(readFileSync(appPath, 'utf8')).toBe('{ this is not json\n');
    const parsed = ownedSchema.parse(JSON.parse(readFileSync(cli, 'utf8')));
    expect(parsed.mcpServers.concord.env).toEqual({ CONCORD_AGENT_KIND: 'warp' });
  });

  it('removes only an owned server and keeps the rest of the file', () => {
    const { env } = home('concord-warp-remove-');
    const app = warpAppGlobalMcpPath(env);
    mkdirSync(join(env.HOME, '.warp'), { recursive: true });
    writeFileSync(
      app,
      `${JSON.stringify(
        {
          mcpServers: {
            notes: { command: 'notes' },
            concord: { command: 'concord-mcp', env: { CONCORD_AGENT_KIND: 'warp' } },
          },
        },
        null,
        2,
      )}\n`,
    );
    const cli = warpCliMcpPath(env, 'darwin');
    if (cli === undefined) throw new Error('macOS CLI MCP path is documented');
    installWarpUserConfigs(env, 'darwin', 'warp');
    uninstallWarpUserConfigs(env, 'darwin');

    const left: unknown = JSON.parse(readFileSync(app, 'utf8'));
    expect(
      z.object({ mcpServers: z.object({ notes: z.object({ command: z.string() }) }) }).parse(left)
        .mcpServers.notes.command,
    ).toBe('notes');
    expect(readFileSync(app, 'utf8')).not.toContain('concord');
    expect(readFileSync(cli, 'utf8')).not.toContain('concord-mcp');
  });

  it('keeps a pinned CONCORD_REPO_ROOT on rewrite and leaves that entry on uninstall', () => {
    const { env } = home('concord-warp-pinned-');
    const path = warpAppGlobalMcpPath(env);
    mkdirSync(join(env.HOME, '.warp'), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          mcpServers: {
            notes: { command: 'notes' },
            concord: {
              command: 'concord-mcp',
              env: { CONCORD_REPO_ROOT: '/pinned/project' },
              disabled: true,
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    installWarpUserConfigs(env, 'linux', 'warp');
    const rewritten = ownedSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    expect(rewritten.mcpServers.concord.env).toEqual({
      CONCORD_AGENT_KIND: 'warp',
      CONCORD_REPO_ROOT: '/pinned/project',
    });
    expect(rewritten.mcpServers.concord.disabled).toBe(true);
    expect(rewritten.mcpServers.notes?.command).toBe('notes');

    uninstallWarpUserConfigs(env, 'linux');
    const afterUninstall = ownedSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    expect(afterUninstall.mcpServers.concord.env?.['CONCORD_REPO_ROOT']).toBe('/pinned/project');
    expect(afterUninstall.mcpServers.notes?.command).toBe('notes');

    applyGlobalMode(env, false, { registrations: ['warp'] });
    const afterGlobalOff = ownedSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    expect(afterGlobalOff.mcpServers.concord.env?.['CONCORD_REPO_ROOT']).toBe('/pinned/project');
  });
});

describe('Warp config precedence', () => {
  it('keeps project and user files independent', () => {
    const { env } = home('concord-warp-precedence-');
    const repo = mkdtempSync(join(tmpdir(), 'concord-warp-repo-'));
    installMcpConfigs(repo);
    const project = readFileSync(warpProjectMcpPath(repo), 'utf8');
    expect(project).toContain('"CONCORD_AGENT_KIND": "warp"');
    expect(existsSync(warpAppGlobalMcpPath(env))).toBe(false);

    installWarpUserConfigs(env, 'linux', 'warp');
    const userFile = readFileSync(warpAppGlobalMcpPath(env), 'utf8');
    expect(userFile).not.toContain('CONCORD_REPO_ROOT');
    expect(readFileSync(warpProjectMcpPath(repo), 'utf8')).toBe(project);

    installMcpConfigs(repo);
    expect(readFileSync(warpAppGlobalMcpPath(env), 'utf8')).toBe(userFile);
  });

  it('merges into an existing WARP.md and does not create one', () => {
    const plain = mkdtempSync(join(tmpdir(), 'concord-warp-rules-plain-'));
    installConcord(plain);
    expect(existsSync(join(plain, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(plain, 'WARP.md'))).toBe(false);

    const repo = mkdtempSync(join(tmpdir(), 'concord-warp-rules-'));
    writeFileSync(join(repo, 'WARP.md'), '# Keep this\n');
    const written = installConcord(repo);
    expect(written).toContain('WARP.md');
    const once = readFileSync(join(repo, 'WARP.md'), 'utf8');
    installConcord(repo);
    const twice = readFileSync(join(repo, 'WARP.md'), 'utf8');
    expect(twice).toBe(once);
    expect(twice).toContain('# Keep this');
    expect(twice).toContain('start_work');
    expect(twice).not.toContain('Warp');
  });

  it('leaves a malformed project Warp file untouched without blocking other clients', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'concord-warp-broken-setup-'));
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, '.warp'), { recursive: true });
    const broken = '{ not json\n';
    writeFileSync(join(repo, '.warp', '.mcp.json'), broken);
    const { env } = home('concord-warp-broken-home-');

    const result = await runSetup(repo, {
      env: { ...env, CONCORD_REPO_ROOT: repo },
      global: false,
    });

    expect(readFileSync(join(repo, '.warp', '.mcp.json'), 'utf8')).toBe(broken);
    expect(result.written).not.toContain(join('.warp', '.mcp.json'));
    expect(readFileSync(join(repo, '.gemini', 'settings.json'), 'utf8')).toContain('concord-mcp');
    expect(readFileSync(join(repo, '.grok', 'config.toml'), 'utf8')).toContain('concord-mcp');
  });

  it('reports Warp app and CLI registration separately', () => {
    const concord = `${JSON.stringify({
      mcpServers: { concord: { command: 'concord-mcp', env: { CONCORD_AGENT_KIND: 'warp' } } },
    })}\n`;

    const cliOnly = home('concord-warp-cli-only-');
    mkdirSync(join(cliOnly.env.HOME, '.warp_cli'), { recursive: true });
    const cliPath = warpCliMcpPath(cliOnly.env, 'darwin');
    if (cliPath === undefined) throw new Error('macOS CLI MCP path is documented');
    writeFileSync(cliPath, concord);
    const cliStatus = statusWarp('warp', cliOnly.env, undefined, 'darwin');
    expect(cliStatus).toMatchObject({
      status: 'installed',
      capabilities: ['pull'],
      installedPath: cliPath,
    });
    expect(cliStatus.detail).toContain(
      `Concord is registered in Warp Agent CLI MCP config (${cliPath}).`,
    );
    expect(cliStatus.detail).toContain(
      `Warp app MCP config (${warpAppGlobalMcpPath(cliOnly.env)}) is not registered.`,
    );
    expect(cliStatus.detail).not.toContain('registered in Warp app MCP config');

    const appOnly = home('concord-warp-app-only-');
    mkdirSync(join(appOnly.env.HOME, '.warp'), { recursive: true });
    const appPath = warpAppGlobalMcpPath(appOnly.env);
    writeFileSync(appPath, concord);
    const appStatus = statusWarp('warp', appOnly.env, undefined, 'darwin');
    expect(appStatus).toMatchObject({
      status: 'installed',
      capabilities: ['pull'],
      installedPath: appPath,
    });
    expect(appStatus.detail).toContain(
      `Concord is registered in Warp app MCP config (${appPath}).`,
    );
    expect(appStatus.detail).toContain(
      `Warp Agent CLI MCP config (${warpCliMcpPath(appOnly.env, 'darwin') ?? ''}) is not registered.`,
    );

    installWarpUserConfigs(appOnly.env, 'darwin', 'warp');
    const appOnlyCli = warpCliMcpPath(appOnly.env, 'darwin');
    if (appOnlyCli === undefined) throw new Error('macOS CLI MCP path is documented');
    const bothStatus = statusWarp('warp', appOnly.env, undefined, 'darwin');
    expect(bothStatus.detail).toContain(
      `Concord is registered in Warp app MCP config (${appPath}) and Warp Agent CLI MCP config (${appOnlyCli}).`,
    );
  });

  it('reports pull only for an auto-started file, and withholds it for project config alone', () => {
    expect(HARNESS_CONFIGS.warp.installedCapabilities).toEqual(['pull']);
    expect(HARNESS_CONFIGS.warp.defaultCapability).toEqual({
      transport: 'pull',
      reach: [],
      operations: ['pull'],
    });
    expect(HARNESS_CONFIGS.warp.monitor).toMatchObject({ verified: false, background: false });

    const missing = home('concord-warp-missing-');
    expect(statusWarp(undefined, missing.env, undefined, 'linux')).toMatchObject({
      detected: false,
      status: 'not_detected',
      capabilities: [],
    });

    const { env } = home('concord-warp-status-');
    mkdirSync(join(env.HOME, '.warp'));
    const detected = statusWarp(undefined, env, undefined, 'linux');
    expect(detected).toMatchObject({ detected: true, status: 'action_required', capabilities: [] });
    expect(detected.detail).toContain('unpublished');
    expect(detected.detail).toContain('unverified');

    installWarpUserConfigs(env, 'linux', undefined);
    const installed = statusWarp(undefined, env, undefined, 'linux');
    expect(installed).toMatchObject({ status: 'installed', capabilities: ['pull'] });
    expect(installed.capabilities).not.toContain('steer');
    expect(installed.capabilities).not.toContain('idle');
    expect(installed.capabilities).not.toContain('busy');
    expect(installed.detail).toContain('unverified');
    expect(installed.detail).toContain('do not auto-start');

    const repo = mkdtempSync(join(tmpdir(), 'concord-warp-project-only-'));
    const projectOnly = home('concord-warp-project-only-');
    mkdirSync(join(projectOnly.env.HOME, '.warp'));
    installMcpConfigs(repo);
    const projectStatus = statusWarp('warp', projectOnly.env, repo, 'win32');
    expect(projectStatus).toMatchObject({ status: 'action_required', capabilities: [] });
    expect(projectStatus.detail).toContain('approve');

    const custom = home('concord-warp-custom-status-');
    mkdirSync(join(custom.env.HOME, '.warp'), { recursive: true });
    writeFileSync(
      warpAppGlobalMcpPath(custom.env),
      `${JSON.stringify({ mcpServers: { concord: { command: 'my-wrapper' } } })}\n`,
    );
    const blocked = statusWarp('warp', custom.env, undefined, 'darwin');
    expect(blocked.status).toBe('action_required');
    expect(blocked.detail).toContain('left it unchanged');

    const broken = home('concord-warp-broken-status-');
    mkdirSync(join(broken.env.HOME, '.warp'), { recursive: true });
    writeFileSync(warpAppGlobalMcpPath(broken.env), '{');
    expect(statusWarp('warp', broken.env, undefined, 'darwin').status).toBe('error');
  });
});

describe('Warp adapter wiring', () => {
  it('installs and removes the user file through the global adapter entry points', () => {
    const { home: homeDir, env } = home('concord-warp-adapter-');
    const bin = join(homeDir, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'warp', 'warp 1.0.0');
    const scoped = { ...env, PATH: bin };

    const report = installGlobalAdapters(import.meta.url, scoped, undefined, LASTING);
    expect(report.find((entry) => entry.harness === 'warp')).toMatchObject({
      detected: true,
      status: 'installed',
      capabilities: ['pull'],
    });
    if (process.platform === 'darwin') {
      expect(existsSync(join(homeDir, '.warp_cli', '.mcp.json'))).toBe(true);
    } else {
      expect(existsSync(join(homeDir, '.warp_cli'))).toBe(false);
    }

    const removed = uninstallGlobalAdapters(scoped);
    expect(removed.find((entry) => entry.harness === 'warp')?.status).toBe('action_required');
    expect(readFileSync(warpAppGlobalMcpPath(scoped), 'utf8')).not.toContain('concord-mcp');
  });

  it('global mode writes the same user file and leaves a malformed one alone', () => {
    const { home: homeDir, env } = home('concord-warp-global-');
    const bin = join(homeDir, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'warp', 'warp 1.0.0');
    const scoped = { ...env, PATH: bin };

    const enabled = applyGlobalMode(scoped, true);
    expect(enabled.registrations).toContain('warp');
    const path = warpAppGlobalMcpPath(scoped);
    const first = readFileSync(path, 'utf8');
    applyGlobalMode(scoped, true, { registrations: enabled.registrations });
    expect(readFileSync(path, 'utf8')).toBe(first);

    const broken = home('concord-warp-global-bad-');
    const brokenBin = join(broken.home, 'bin');
    mkdirSync(brokenBin);
    writeFakeVersion(brokenBin, 'warp', 'warp 1.0.0');
    const brokenPath = warpAppGlobalMcpPath(broken.env);
    mkdirSync(join(broken.env.HOME, '.warp'), { recursive: true });
    writeFileSync(brokenPath, '{');
    const warned = applyGlobalMode({ ...broken.env, PATH: brokenBin }, true);
    expect(warned.warnings.some((warning) => warning.includes(brokenPath))).toBe(true);
    expect(readFileSync(brokenPath, 'utf8')).toBe('{');
  });

  it('removes each owned Warp file separately when global mode drops its registration', () => {
    const { env } = home('concord-warp-global-off-');
    installWarpUserConfigs(env, 'darwin', 'warp');
    const cli = warpCliMcpPath(env, 'darwin');
    if (cli === undefined) throw new Error('macOS CLI MCP path is documented');
    const off = applyGlobalMode(env, false, { registrations: ['warp', 'warp-cli'] });
    expect(off.registrations).toEqual([]);
    expect(readFileSync(warpAppGlobalMcpPath(env), 'utf8')).not.toContain('concord-mcp');
    expect(readFileSync(cli, 'utf8')).not.toContain('concord-mcp');
  });

  it('leaves the Warp app file alone when global mode only added the CLI file', () => {
    const { env } = home('concord-warp-global-cli-only-');
    installWarpUserConfigs(env, 'darwin', 'warp');
    const cli = warpCliMcpPath(env, 'darwin');
    if (cli === undefined) throw new Error('macOS CLI MCP path is documented');
    const off = applyGlobalMode(env, false, { registrations: ['warp-cli'] });
    expect(off.registrations).toEqual([]);
    expect(readFileSync(warpAppGlobalMcpPath(env), 'utf8')).toContain('concord-mcp');
    expect(readFileSync(cli, 'utf8')).not.toContain('concord-mcp');

    const second = home('concord-warp-global-app-only-');
    installWarpUserConfigs(second.env, 'darwin', 'warp');
    const secondCli = warpCliMcpPath(second.env, 'darwin');
    if (secondCli === undefined) throw new Error('macOS CLI MCP path is documented');
    applyGlobalMode(second.env, false, { registrations: ['warp'] });
    expect(readFileSync(warpAppGlobalMcpPath(second.env), 'utf8')).not.toContain('concord-mcp');
    expect(readFileSync(secondCli, 'utf8')).toContain('concord-mcp');
  });
});
