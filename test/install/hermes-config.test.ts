import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';

import { load } from 'js-yaml';
import { capabilityFor, monitorCapabilityFor } from '../../src/domain/delivery.js';
import { dirname, join } from 'node:path';
import {
  installGlobalAdapters,
  statusAdapter,
  uninstallGlobalAdapters,
} from '../../src/install/adapters/index.js';

import { afterEach, describe, expect, it } from 'vitest';

import {
  hermesConfigInstalled,
  hermesConfigPath,
  installHermesMcpConfig,
  uninstallHermesMcpConfig,
} from '../../src/install/hermes-config.js';
import { canSymlinkFile } from '../helpers/symlink.js';

const temporaryHomes: string[] = [];
afterEach(() => {
  for (const home of temporaryHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'concord-hermes-test-'));
  temporaryHomes.push(home);
  const env = { HOME: home, CODEX_HOME: join(home, '.codex') };
  return { env, path: hermesConfigPath(env) };
}

function seed(path: string, yaml: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, yaml);
}

describe('Hermes MCP config', () => {
  it('detects and installs the Hermes adapter through global setup', () => {
    const { env, path } = fixture();
    const bin = join(env.HOME, 'bin');
    mkdirSync(bin);
    const hermes = join(bin, process.platform === 'win32' ? 'hermes.cmd' : 'hermes');
    writeFileSync(
      hermes,
      process.platform === 'win32'
        ? '@echo Hermes Agent v0.22.5\r\n'
        : '#!/bin/sh\necho Hermes Agent v0.22.5\n',
    );
    if (process.platform !== 'win32') chmodSync(hermes, 0o755);
    const runtimeEnv = { ...env, PATH: bin };
    expect(statusAdapter('hermes', runtimeEnv).status).toBe('action_required');
    installGlobalAdapters(import.meta.url, runtimeEnv);
    expect(statusAdapter('hermes', runtimeEnv)).toMatchObject({
      status: 'installed',
      capabilities: ['pull', 'busy'],
    });
    expect(statusAdapter('hermes', runtimeEnv).detail).toContain('workspace');
    expect(capabilityFor('hermes')).toEqual({
      transport: 'pull',
      reach: ['busy'],
      operations: ['pull', 'steer'],
    });
    expect(monitorCapabilityFor('hermes')).toEqual({
      transport: 'pull',
      reach: ['busy'],
      operations: ['pull', 'steer'],
    });
    const parsed = load(readFileSync(path, 'utf8'));
    // The server pins no session or workspace: Hermes would resolve both to `$HOME`.
    expect(parsed).toMatchObject({
      mcp_servers: { concord: { env: { CONCORD_AGENT_KIND: 'hermes' } } },
      hooks: { pre_llm_call: [{ command: 'concord hook hermes-pre-llm-call', timeout: 30 }] },
    });
    expect(existsSync(path)).toBe(true);
    uninstallGlobalAdapters(runtimeEnv);
    expect(statusAdapter('hermes', runtimeEnv).status).toBe('action_required');
  });

  it('requires Hermes 0.22.5', () => {
    const { env, path } = fixture();
    const bin = join(env.HOME, 'bin');
    mkdirSync(bin);
    const hermes = join(bin, 'hermes');
    writeFileSync(hermes, '#!/bin/sh\necho Hermes Agent v0.21.4\n');
    chmodSync(hermes, 0o755);
    const runtimeEnv = { ...env, PATH: bin };

    expect(statusAdapter('hermes', runtimeEnv).status).toBe('unsupported_version');
    installGlobalAdapters(import.meta.url, runtimeEnv);
    expect(existsSync(path)).toBe(false);
  });

  it('uses the Hermes home override', () => {
    const { env } = fixture();
    expect(hermesConfigPath(env)).toBe(join(env.HOME, '.hermes', 'config.yaml'));
    expect(hermesConfigPath({ ...env, HERMES_HOME: join(env.HOME, 'custom') })).toBe(
      join(env.HOME, 'custom', 'config.yaml'),
    );
  });

  it('treats empty Hermes home overrides as absent', () => {
    const { env, path } = fixture();
    expect(hermesConfigPath({ ...env, HERMES_HOME: '' })).toBe(path);
    expect(hermesConfigPath({ ...env, HERMES_HOME: '   ' })).toBe(path);
  });

  it.skipIf(!canSymlinkFile())(
    'preserves a symlinked config when installing and uninstalling',
    () => {
      const { env, path } = fixture();
      const target = join(env.HOME, 'shared.yaml');
      seed(target, 'model: original\n');
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(target, path);
      installHermesMcpConfig(env);
      expect(readFileSync(target, 'utf8')).toContain('@concord-ai/concord-mcp');
      uninstallHermesMcpConfig(env);
      expect(readFileSync(target, 'utf8')).toContain('model: original');
      expect(readFileSync(path, 'utf8')).toBe(readFileSync(target, 'utf8'));
    },
  );

  it.skipIf(!canSymlinkFile())('preserves a dangling symlinked config when installing', () => {
    const { env, path } = fixture();
    const target = join(env.HOME, 'non-existent-target.yaml');
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
    installHermesMcpConfig(env);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf8')).toContain('@concord-ai/concord-mcp');
    expect(readFileSync(path, 'utf8')).toBe(readFileSync(target, 'utf8'));
  });

  it.skipIf(!canSymlinkFile())(
    'resolves a relative config link against a symlinked Hermes home',
    () => {
      const { env, path } = fixture();
      const realHome = join(env.HOME, 'dotfiles', 'hermes');
      const shared = join(env.HOME, 'dotfiles', 'shared.yaml');
      mkdirSync(realHome, { recursive: true });
      seed(shared, 'model: original\n');
      symlinkSync(realHome, dirname(path), 'dir');
      symlinkSync(join('..', 'shared.yaml'), path);
      installHermesMcpConfig(env);
      expect(readFileSync(shared, 'utf8')).toContain('@concord-ai/concord-mcp');
      expect(readFileSync(shared, 'utf8')).toContain('model: original');
      expect(existsSync(join(env.HOME, 'shared.yaml'))).toBe(false);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(!canSymlinkFile())('follows a dangling two-link chain to its final target', () => {
    const { env, path } = fixture();
    const shared = join(env.HOME, 'shared.yaml');
    const missing = join(env.HOME, 'missing.yaml');
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(missing, shared);
    symlinkSync(shared, path);
    installHermesMcpConfig(env);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(lstatSync(shared).isSymbolicLink()).toBe(true);
    expect(readFileSync(missing, 'utf8')).toContain('@concord-ai/concord-mcp');
  });

  it('installs, detects, and uninstalls without removing other servers or settings', () => {
    const { env, path } = fixture();
    seed(path, 'model: test\nmcp_servers:\n  other:\n    command: python\n');
    expect(hermesConfigInstalled(env)).toBe(false);
    installHermesMcpConfig(env);
    expect(hermesConfigInstalled(env)).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('@concord-ai/concord-mcp');
    uninstallHermesMcpConfig(env);
    expect(hermesConfigInstalled(env)).toBe(false);
    const remaining = readFileSync(path, 'utf8');
    expect(remaining).toContain('other:');
    expect(remaining).toContain('model: test');
    uninstallHermesMcpConfig(env);
    expect(readFileSync(path, 'utf8')).toBe(remaining);
  });

  it('writes private settings atomically without leaving temporary files', () => {
    const { env, path } = fixture();
    seed(path, 'model: original\n');
    chmodSync(path, 0o644);

    installHermesMcpConfig(env);
    // Windows does not expose POSIX mode bits through statSync; check 0600 on POSIX.
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dirname(path))).toEqual(['config.yaml']);
    expect(readFileSync(path, 'utf8')).toContain('model: original');

    uninstallHermesMcpConfig(env);
    expect(readdirSync(dirname(path))).toEqual(['config.yaml']);
    expect(readFileSync(path, 'utf8')).toContain('model: original');
  });

  it('replaces the home-pinning server env an earlier release wrote', () => {
    const { env, path } = fixture();
    seed(
      path,
      [
        'mcp_servers:',
        '  concord:',
        '    command: npx',
        "    args: ['-y', '@concord-ai/concord-mcp']",
        '    env:',
        "      HERMES_SESSION_ID: '${HERMES_SESSION_ID}'",
        '      CONCORD_AGENT_KIND: hermes',
        "      CONCORD_REPO_ROOT: '${workspaceFolder}'",
        '      OTHER: kept',
        '    enabled: true',
        '',
      ].join('\n'),
    );
    expect(hermesConfigInstalled(env)).toBe(false);
    installHermesMcpConfig(env);
    expect(hermesConfigInstalled(env)).toBe(true);
    expect(load(readFileSync(path, 'utf8'))).toMatchObject({
      mcp_servers: { concord: { env: { CONCORD_AGENT_KIND: 'hermes', OTHER: 'kept' } } },
    });
    expect(readFileSync(path, 'utf8')).not.toContain('workspaceFolder');
  });

  it('keeps other hooks, and adds its own once however often it installs', () => {
    const { env, path } = fixture();
    seed(
      path,
      [
        'hooks:',
        '  pre_llm_call:',
        '    - command: ~/bin/mine.sh',
        '  post_tool_call:',
        '    - command: ~/bin/audit.sh',
        '',
      ].join('\n'),
    );
    installHermesMcpConfig(env);
    installHermesMcpConfig(env);
    expect(load(readFileSync(path, 'utf8'))).toMatchObject({
      hooks: {
        pre_llm_call: [
          { command: '~/bin/mine.sh' },
          { command: 'concord hook hermes-pre-llm-call', timeout: 30 },
        ],
        post_tool_call: [{ command: '~/bin/audit.sh' }],
      },
    });
    uninstallHermesMcpConfig(env);
    expect(load(readFileSync(path, 'utf8'))).toEqual({
      mcp_servers: {},
      hooks: {
        pre_llm_call: [{ command: '~/bin/mine.sh' }],
        post_tool_call: [{ command: '~/bin/audit.sh' }],
      },
    });
  });

  it("keeps the user's own hooks as written when it adds one to their list", () => {
    const { env, path } = fixture();
    // Hermes reads with PyYAML, where a bare `off` is a boolean and a quoted one is not.
    const hooks = [
      '    - command: mine.sh # my hook',
      '      env: { FLAG: "off", COUNT: 1_000 }',
      '    - command: mine.sh # the same hook to a reader that has no `off`',
      '      env: { FLAG: off, COUNT: 1_000 }',
    ].join('\n');
    const source = `limit: 1_000\nhooks:\n  pre_llm_call:\n${hooks}\n`;
    seed(path, source);
    installHermesMcpConfig(env);
    expect(readFileSync(path, 'utf8')).toContain(`${source}    - `);
    uninstallHermesMcpConfig(env);
    expect(readFileSync(path, 'utf8')).toBe(`${source}mcp_servers: {}\n`);
  });

  it('is not installed without its hook', () => {
    const { env, path } = fixture();
    installHermesMcpConfig(env);
    const config = readFileSync(path, 'utf8');
    writeFileSync(path, config.slice(0, config.indexOf('hooks:')));
    expect(hermesConfigInstalled(env)).toBe(false);
  });

  it('rejects a different npx package as installed', () => {
    const { env, path } = fixture();
    seed(path, 'mcp_servers:\n  concord:\n    command: npx\n    args: [other-package]\n');
    expect(hermesConfigInstalled(env)).toBe(false);
  });

  it('does not create config when uninstalling a missing installation', () => {
    const { env, path } = fixture();
    uninstallHermesMcpConfig(env);
    expect(existsSync(path)).toBe(false);
  });

  it('continues global cleanup when Hermes YAML is malformed', () => {
    const { env, path } = fixture();
    const original = 'mcp_servers: [invalid\n';
    seed(path, original);
    expect(() => uninstallGlobalAdapters(env)).not.toThrow();
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('rejects invalid server maps without overwriting existing config', () => {
    const { env, path } = fixture();
    const original = 'mcp_servers:\n  - bad\n';
    seed(path, original);
    expect(() => {
      installHermesMcpConfig(env);
    }).toThrow();
    expect(readFileSync(path, 'utf8')).toBe(original);
  });
});

describe('Hermes setup leaves the rest of config.yaml alone', () => {
  it('keeps comments, long numbers and on/off values', () => {
    const { env, path } = fixture();
    seed(
      path,
      '# my hermes setup\ndiscord:\n  free_response_channels:\n    - 1234567890123456789\n' +
        '  require_mention: off\n',
    );
    installHermesMcpConfig(env);
    const written = readFileSync(path, 'utf8');
    expect(written).toContain('# my hermes setup');
    expect(written).toContain('1234567890123456789');
    expect(written).toContain('require_mention: off\n');
  });

  it.each([
    ['empty', ''],
    ['comment-only', '# nothing here yet\n'],
    ['comment-only with Windows line endings', '# my config\r\n'],
    ['only a document start and a comment', '---\n# comment\n'],
    ['only null', 'null\n'],
  ])('installs when config.yaml is %s', (_name, content) => {
    const { env, path } = fixture();
    seed(path, content);
    installHermesMcpConfig(env);
    expect(hermesConfigInstalled(env)).toBe(true);
    const comment = /# [^\r\n]+/u.exec(content)?.[0];
    if (comment !== undefined) expect(readFileSync(path, 'utf8')).toContain(comment);
  });
});

describe('Hermes setup with YAML anchors and aliases', () => {
  it.each([
    [
      'shares the env setup edits',
      'mcp_servers:\n  concord:\n    env: &shared\n      CONCORD_REPO_ROOT: /shared\n' +
        '  other:\n    env: *shared\n',
      'mcp_servers.other.env',
      { CONCORD_REPO_ROOT: '/shared' },
    ],
    [
      'merges the env setup edits',
      'mcp_servers:\n  concord:\n    env: &shared\n      A: 1\n' +
        '  other:\n    env:\n      <<: *shared\n',
      'mcp_servers.other.env',
      { '<<': { A: 1 } },
    ],
    [
      'shares a hook list setup rewrites',
      'hooks:\n  pre_llm_call: &mine\n    - command: mine.sh\n  post_tool_call: *mine\n',
      'hooks.post_tool_call',
      [{ command: 'mine.sh' }],
    ],
  ])('leaves another entry unchanged when it %s', (_name, yaml, key, value) => {
    const { env, path } = fixture();
    seed(path, yaml);
    installHermesMcpConfig(env);
    expect(hermesConfigInstalled(env)).toBe(true);
    expect(load(readFileSync(path, 'utf8'))).toHaveProperty(key, value);
  });

  it('keeps long numbers when the entry it edits is the alias', () => {
    const { env, path } = fixture();
    seed(
      path,
      'mcp_servers:\n  other:\n    env: &shared\n      ID: 1234567890123456789\n' +
        '  concord:\n    env: *shared # keep\n',
    );
    installHermesMcpConfig(env);
    const written = readFileSync(path, 'utf8');
    expect(written.match(/ID: 1234567890123456789$/gmu)).toHaveLength(2);
    // Hermes reads with PyYAML, which rejects an anchor defined twice.
    expect(written.match(/&shared/gu)).toHaveLength(1);
    expect(written).toContain('# keep');
  });

  it('uninstalls a server whose env another one aliases', () => {
    const { env, path } = fixture();
    seed(path, 'mcp_servers:\n  concord:\n    env: &mine\n      A: 1\n  other:\n    env: *mine\n');
    uninstallHermesMcpConfig(env);
    expect(load(readFileSync(path, 'utf8'))).toEqual({
      mcp_servers: { other: { env: { A: 1 } } },
    });
  });
});

describe('Hermes setup with YAML number edge cases', () => {
  it('keeps infinity and not-a-number values', () => {
    const { env, path } = fixture();
    const odd = 'top: .inf\nbottom: -.inf\nnone: .nan\n';
    seed(path, odd);
    installHermesMcpConfig(env);
    expect(readFileSync(path, 'utf8')).toContain(odd);
  });
});
