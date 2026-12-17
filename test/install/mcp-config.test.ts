import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  CONCORD_SERVER_COMMAND,
  CONCORD_SERVER_KEY,
  McpConfigParseError,
  installMcpConfigs,
  isConcordWrittenEntry,
  removeGlobalCursorConcord,
  upsertGeminiSettings,
  upsertGrokMcpServer,
  upsertMcpServer,
  hasGrokMcpServer,
  hasUserGrokMcpServer,
  junieServerCommand,
  removeGrokMcpServer,
} from '../../src/install/mcp-config.js';

describe('upsertMcpServer', () => {
  it('registers the concord server in an empty config', () => {
    const out = upsertMcpServer(undefined, '/tmp/project');
    expect(out).toContain('mcpServers');
    expect(out).toContain(CONCORD_SERVER_KEY);
    expect(out).toContain(CONCORD_SERVER_COMMAND);
    expect(out).toContain('"CONCORD_REPO_ROOT": "/tmp/project"');
    expect(out.endsWith('\n')).toBe(true);
  });

  it('is idempotent: re-running produces identical output', () => {
    const once = upsertMcpServer(undefined, '/tmp/project');
    const twice = upsertMcpServer(once, '/tmp/project');
    expect(twice).toBe(once);
  });

  it('preserves other servers and unrelated top-level keys', () => {
    const existing = JSON.stringify({
      $schema: 'https://example.test/schema.json',
      mcpServers: { other: { command: 'other-server', args: ['--flag'] } },
    });
    const out = upsertMcpServer(existing, '/tmp/project');
    expect(out).toContain('"$schema"');
    expect(out).toContain('other-server');
    expect(out).toContain('--flag');
    expect(out).toContain(CONCORD_SERVER_COMMAND);
  });

  it('does not duplicate the server when it is already present', () => {
    const twice = upsertMcpServer(upsertMcpServer(undefined, '/tmp/project'), '/tmp/project');
    expect(twice.split(CONCORD_SERVER_COMMAND).length - 1).toBe(1);
  });

  it('supports extra environment variables such as CONCORD_AGENT_KIND', () => {
    const out = upsertMcpServer(undefined, '/tmp/project', { CONCORD_AGENT_KIND: 'antigravity' });
    expect(out).toContain('"CONCORD_AGENT_KIND": "antigravity"');
    expect(out).toContain('"CONCORD_REPO_ROOT": "/tmp/project"');
  });

  it('throws on malformed JSON rather than discarding it', () => {
    expect(() => upsertMcpServer('{ not json', '/tmp/project')).toThrow();
  });

  it('keeps user fields on the Concord entry while refreshing command, args, and env', () => {
    const existing = JSON.stringify({
      mcpServers: {
        concord: {
          command: 'npx',
          args: ['-y', '@concord-ai/concord-mcp@0.23.0'],
          env: { CONCORD_REPO_ROOT: '/old/root' },
          disabled: false,
          timeout: 30,
        },
      },
    });
    const out = upsertMcpServer(existing, '/tmp/project', { CONCORD_AGENT_KIND: 'cline' });
    expect(out).toContain('"disabled": false');
    expect(out).toContain('"timeout": 30');
    expect(out).toContain('"CONCORD_REPO_ROOT": "/tmp/project"');
    expect(out).toContain('"CONCORD_AGENT_KIND": "cline"');
    // The runner shape migrates to the bare command; args go, and env is rewritten.
    expect(out).not.toContain('"args"');
    expect(out).not.toContain('/old/root');
  });
});

describe('installMcpConfigs', () => {
  it('writes every project-scoped harness target', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-mcp-config-'));
    const written = installMcpConfigs(root);

    expect(written).toEqual([
      '.mcp.json',
      join('.cursor', 'mcp.json'),
      join('.agents', 'mcp_config.json'),
      join('.github', 'mcp.json'),
      join('.kiro', 'settings', 'mcp.json'),
      join('.junie', 'mcp', 'mcp.json'),
      join('.qwen', 'settings.json'),
      join('.gemini', 'settings.json'),
      join('.grok', 'config.toml'),
    ]);
    for (const relPath of written) {
      expect(existsSync(join(root, relPath))).toBe(true);
      const content = readFileSync(join(root, relPath), 'utf8');
      expect(content).toContain(CONCORD_SERVER_COMMAND);
      const escapedRoot = JSON.stringify(root).slice(1, -1);
      expect(content.includes(root) || content.includes(escapedRoot)).toBe(true);
    }
    const pinnedKind = (relPath: string): string | undefined =>
      z
        .object({
          mcpServers: z.object({
            concord: z.object({ env: z.object({ CONCORD_AGENT_KIND: z.string().optional() }) }),
          }),
        })
        .parse(JSON.parse(readFileSync(join(root, relPath), 'utf8'))).mcpServers.concord.env
        .CONCORD_AGENT_KIND;
    expect(pinnedKind(join('.agents', 'mcp_config.json'))).toBe('antigravity');
    expect(pinnedKind(join('.github', 'mcp.json'))).toBe('copilot-cli');
    // Read by more than one harness, so each resolves its own session instead.
    expect(pinnedKind('.mcp.json')).toBeUndefined();
    const gemini = z
      .object({
        tools: z.object({ shell: z.object({ backgroundCompletionBehavior: z.string() }) }),
        experimental: z.object({ modelSteering: z.boolean() }),
      })
      .parse(JSON.parse(readFileSync(join(root, '.gemini', 'settings.json'), 'utf8')));
    expect(gemini.tools.shell.backgroundCompletionBehavior).toBe('inject');
    expect(gemini.experimental.modelSteering).toBe(true);
  });

  it('writes the command Junie can spawn into the Junie project config', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-mcp-config-'));

    installMcpConfigs(root);

    const entry = z
      .object({
        mcpServers: z.object({
          concord: z.object({
            command: z.string(),
            env: z.object({ CONCORD_AGENT_KIND: z.string() }),
          }),
        }),
      })
      .parse(JSON.parse(readFileSync(join(root, '.junie', 'mcp', 'mcp.json'), 'utf8')))
      .mcpServers.concord;
    expect(entry.command).toBe(junieServerCommand());
    expect(entry.env.CONCORD_AGENT_KIND).toBe('junie');
  });

  it('refreshes a Concord-owned Junie project entry with the current command', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-mcp-config-'));
    const mcpDir = join(root, '.junie', 'mcp');
    mkdirSync(mcpDir, { recursive: true });
    writeFileSync(
      join(mcpDir, 'mcp.json'),
      `${JSON.stringify(
        {
          mcpServers: {
            concord: {
              command: CONCORD_SERVER_COMMAND,
              env: { CONCORD_REPO_ROOT: root, CONCORD_AGENT_KIND: 'junie' },
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    installMcpConfigs(root);

    const entry = z
      .object({
        mcpServers: z.object({
          concord: z.object({
            command: z.string(),
            env: z.object({ CONCORD_REPO_ROOT: z.string(), CONCORD_AGENT_KIND: z.string() }),
          }),
        }),
      })
      .parse(JSON.parse(readFileSync(join(mcpDir, 'mcp.json'), 'utf8'))).mcpServers.concord;
    expect(entry.command).toBe(junieServerCommand());
    expect(entry.env.CONCORD_REPO_ROOT).toBe(root);
    expect(entry.env.CONCORD_AGENT_KIND).toBe('junie');
  });

  it('preserves an existing custom user-owned concord server in .agents/mcp_config.json', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-mcp-config-'));
    mkdirSync(join(root, '.agents'), { recursive: true });
    const customConfig = {
      mcpServers: {
        concord: {
          command: 'my-custom-concord',
          args: ['--custom-flag'],
          env: { CUSTOM_VAR: '1' },
        },
      },
    };
    writeFileSync(
      join(root, '.agents', 'mcp_config.json'),
      `${JSON.stringify(customConfig, null, 2)}\n`,
    );

    installMcpConfigs(root);
    const content = readFileSync(join(root, '.agents', 'mcp_config.json'), 'utf8');
    expect(content).toContain('my-custom-concord');
    expect(content).toContain('--custom-flag');
    expect(content).toContain('CUSTOM_VAR');
  });

  it('keeps user fields on a Concord-written runner entry through project setup', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-mcp-config-'));
    const runnerConfig = {
      mcpServers: {
        concord: {
          command: 'npx',
          args: ['-y', '@concord-ai/concord-mcp@0.23.0'],
          env: { CONCORD_REPO_ROOT: '/old/root' },
          disabled: true,
          timeout: 30,
        },
      },
    };
    writeFileSync(join(root, '.mcp.json'), `${JSON.stringify(runnerConfig, null, 2)}\n`);

    installMcpConfigs(root);

    const entry = z
      .object({
        mcpServers: z.object({
          concord: z.object({
            command: z.string(),
            args: z.array(z.string()).optional(),
            env: z.object({ CONCORD_REPO_ROOT: z.string() }),
            disabled: z.boolean(),
            timeout: z.number(),
          }),
        }),
      })
      .parse(JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'))).mcpServers.concord;
    expect(entry.command).toBe(CONCORD_SERVER_COMMAND);
    expect(entry.args).toBeUndefined();
    expect(entry.env.CONCORD_REPO_ROOT).toBe(root);
    expect(entry.disabled).toBe(true);
    expect(entry.timeout).toBe(30);
  });

  it('is idempotent and preserves an existing server', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-mcp-config-'));
    writeFileSync(
      join(root, '.mcp.json'),
      `${JSON.stringify({ mcpServers: { other: { command: 'other-server' } } }, null, 2)}\n`,
    );

    installMcpConfigs(root);
    const first = readFileSync(join(root, '.mcp.json'), 'utf8');
    installMcpConfigs(root);
    const second = readFileSync(join(root, '.mcp.json'), 'utf8');

    expect(first).toContain('other-server');
    expect(first).toContain(CONCORD_SERVER_COMMAND);
    expect(second).toBe(first);
  });

  it('reports the offending path and leaves malformed config untouched', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-mcp-config-'));
    const broken = '{ this is not json\n';
    writeFileSync(join(root, '.mcp.json'), broken);

    expect(() => installMcpConfigs(root)).toThrow(McpConfigParseError);
    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe(broken);
  });
});

describe('upsertGeminiSettings', () => {
  it('enables completion injection and preserves existing Gemini settings', () => {
    const existing = JSON.stringify({
      theme: 'dark',
      tools: { shell: { enableInteractiveShell: true }, custom: { enabled: true } },
      experimental: { customFeature: true },
      mcpServers: { other: { command: 'other' } },
    });
    const once = upsertGeminiSettings(existing, '/tmp/project');
    const twice = upsertGeminiSettings(once, '/tmp/project');
    const parsed = z
      .object({
        theme: z.string(),
        tools: z.object({
          shell: z.object({
            enableInteractiveShell: z.boolean(),
            backgroundCompletionBehavior: z.string(),
          }),
          custom: z.object({ enabled: z.boolean() }),
        }),
        mcpServers: z.record(z.string(), z.unknown()),
        experimental: z.object({ customFeature: z.boolean(), modelSteering: z.boolean() }),
      })
      .parse(JSON.parse(once));

    expect(twice).toBe(once);
    expect(parsed.theme).toBe('dark');
    expect(parsed.tools.shell).toEqual({
      enableInteractiveShell: true,
      backgroundCompletionBehavior: 'inject',
    });
    expect(parsed.tools.custom.enabled).toBe(true);
    expect(parsed.mcpServers).toHaveProperty('other');
    expect(parsed.mcpServers).toHaveProperty(CONCORD_SERVER_KEY);
    expect(parsed.experimental).toEqual({ customFeature: true, modelSteering: true });
  });
});

describe('upsertGrokMcpServer', () => {
  it('is idempotent and preserves unrelated TOML tables', () => {
    const existing = '[ui]\nscreen_mode = "minimal"\n\n[mcp_servers.other]\ncommand = "other"\n';
    const once = upsertGrokMcpServer(existing, '/tmp/project');
    const twice = upsertGrokMcpServer(once, '/tmp/project');

    expect(twice).toBe(once);
    expect(once).toContain('[ui]');
    expect(once).toContain('[mcp_servers.other]');
    expect(once).toContain('[mcp_servers.concord]');
    expect(once).toContain('CONCORD_REPO_ROOT = "/tmp/project"');
  });

  it('replaces Grok CLI-generated Concord tables without duplicating them', () => {
    const existing =
      '[mcp_servers.concord]\ncommand = "old"\nargs = []\n\n' +
      '[mcp_servers.concord.env]\nCONCORD_REPO_ROOT = "/old"\n\n[other]\nvalue = true\n';
    const updated = upsertGrokMcpServer(existing, '/new');

    expect(updated.match(/\[mcp_servers\.concord\]/gu)).toHaveLength(1);
    expect(updated).not.toContain('command = "old"');
    expect(updated).not.toContain('/old');
    expect(updated).toContain('[other]');
  });

  it('refuses an inline mcp_servers table, which TOML cannot add a table to', () => {
    expect(() => upsertGrokMcpServer('mcp_servers = { other = { command = "x" } }\n')).toThrow(
      McpConfigParseError,
    );
    const dotted = upsertGrokMcpServer('mcp_servers.other.command = "x"\n');
    expect(dotted).toContain('[mcp_servers.concord]');
    const afterString = 'prompt = """\n[example]\n"""\nmcp_servers = { other = {} }\n';
    expect(() => upsertGrokMcpServer(afterString)).toThrow(McpConfigParseError);
  });

  it('keeps a multi-line string that quotes a Concord table, and what follows it', () => {
    for (const quote of ['"""', "'''"]) {
      const existing =
        `prompt = ${quote}\n[mcp_servers.concord]\ncommand = "quoted"\n${quote}\n` +
        'after = true\n';
      expect(removeGrokMcpServer(existing)).toBe(existing.trimEnd());
      const updated = upsertGrokMcpServer(existing);
      expect(updated.startsWith(existing)).toBe(true);
      expect(updated.match(/^\[mcp_servers\.concord\]$/gmu)).toHaveLength(2);
    }
  });

  it('still replaces its own tables when one holds a multi-line string', () => {
    const existing =
      '[mcp_servers.concord]\ncommand = "old"\nnote = """\n[other]\n"""\n\n[ui]\nmode = 1\n';
    expect(removeGrokMcpServer(existing)).toBe('[ui]\nmode = 1');
  });

  it('reads quotes inside single-line strings and comments as text', () => {
    for (const before of [`a = '"""'`, "a = \"'''\"", '# """ opens nothing', "a = 1 # '''"]) {
      expect(() => upsertGrokMcpServer(`${before}\nmcp_servers = { other = {} }\n`)).toThrow(
        McpConfigParseError,
      );
      const existing = `${before}\n[mcp_servers.concord]\ncommand = "old"\n`;
      expect(removeGrokMcpServer(existing)).toBe(before);
    }
  });
});

describe('installMcpConfigs with a concord server the user wrote', () => {
  const customGemini = {
    theme: 'dark',
    mcpServers: {
      concord: {
        command: 'node',
        args: ['/opt/my-concord/server.js'],
        env: { MY_TOKEN: 'abc' },
      },
    },
  };
  const customGrok =
    '[mcp_servers.concord]\ncommand = "node"\nargs = ["/opt/my-concord/server.js"]\n\n' +
    '[mcp_servers.concord.env]\nMY_TOKEN = "abc"\n';

  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'concord-mcp-config-'));
    for (const [relPath, content] of Object.entries(files)) {
      mkdirSync(join(root, relPath, '..'), { recursive: true });
      writeFileSync(join(root, relPath), content);
    }
    return root;
  }

  it('keeps the entry in .gemini/settings.json and still applies the shell settings', () => {
    const geminiPath = join('.gemini', 'settings.json');
    const root = project({ [geminiPath]: `${JSON.stringify(customGemini, null, 2)}\n` });

    installMcpConfigs(root);
    const first = readFileSync(join(root, geminiPath), 'utf8');
    installMcpConfigs(root);

    const parsed = z
      .object({
        theme: z.string(),
        mcpServers: z.object({
          concord: z.object({
            command: z.string(),
            args: z.array(z.string()),
            env: z.record(z.string(), z.string()),
          }),
        }),
        tools: z.object({ shell: z.object({ backgroundCompletionBehavior: z.string() }) }),
        experimental: z.object({ modelSteering: z.boolean() }),
      })
      .parse(JSON.parse(first));
    expect(parsed.mcpServers.concord).toEqual(customGemini.mcpServers.concord);
    expect(parsed.theme).toBe('dark');
    expect(parsed.tools.shell.backgroundCompletionBehavior).toBe('inject');
    expect(parsed.experimental.modelSteering).toBe(true);
    expect(readFileSync(join(root, geminiPath), 'utf8')).toBe(first);
  });

  it('keeps the tables in .grok/config.toml untouched', () => {
    const grokPath = join('.grok', 'config.toml');
    const root = project({ [grokPath]: customGrok });

    installMcpConfigs(root);

    expect(readFileSync(join(root, grokPath), 'utf8')).toBe(customGrok);
  });

  it.each([
    ['an inline table', 'mcp_servers = { concord = { command = "node" } }\n'],
    ['a top-level dotted key', 'mcp_servers.concord.command = "concord-mcp"\n'],
    ['a dotted key under [mcp_servers]', '[mcp_servers]\nconcord.command = "concord-mcp"\n'],
  ])('keeps a Grok entry written as %s and finishes setup', (_shape, content) => {
    const grokPath = join('.grok', 'config.toml');
    const root = project({ [grokPath]: content });

    expect(installMcpConfigs(root)).toContain(grokPath);
    expect(readFileSync(join(root, grokPath), 'utf8')).toBe(content);
  });

  it('refreshes a Gemini entry that Concord wrote', () => {
    const geminiPath = join('.gemini', 'settings.json');
    const root = project({ [geminiPath]: upsertGeminiSettings(undefined, '/old/root') });

    installMcpConfigs(root);

    expect(readFileSync(join(root, geminiPath), 'utf8')).toContain(JSON.stringify(root));
  });

  it('refreshes a Grok fence that Concord wrote', () => {
    const grokPath = join('.grok', 'config.toml');
    const root = project({ [grokPath]: upsertGrokMcpServer('[ui]\nmode = 1\n', '/old/root') });

    installMcpConfigs(root);

    const content = readFileSync(join(root, grokPath), 'utf8');
    expect(content).toContain(`CONCORD_REPO_ROOT = ${JSON.stringify(root)}`);
    expect(content).not.toContain('/old/root');
    expect(content).toContain('[ui]');
  });
});

describe('hasUserGrokMcpServer', () => {
  it("is false without a concord server, inside Concord's fence, and for what Concord writes", () => {
    expect(hasUserGrokMcpServer('[mcp_servers.other]\ncommand = "x"\n')).toBe(false);
    expect(hasUserGrokMcpServer(upsertGrokMcpServer(undefined, '/repo'))).toBe(false);
    const written =
      '[mcp_servers.concord]\ncommand = "concord-mcp" # added by grok\nargs = []\nenabled = true\n\n' +
      '[mcp_servers.concord.env]\nCONCORD_REPO_ROOT = "/repo"\nCONCORD_AGENT_KIND = "grok"\n';
    expect(hasUserGrokMcpServer(written)).toBe(false);
  });

  it('is true for another command, arguments, extra environment, or another spelling', () => {
    const entries = [
      '[mcp_servers.concord]\ncommand = "old"\nargs = []\n',
      '[mcp_servers.concord]\ncommand = "concord-mcp"\nargs = ["--flag"]\n',
      '[mcp_servers.concord]\ncommand = "concord-mcp"\n[mcp_servers.concord.env]\nMY_TOKEN = "a"\n',
      '[mcp_servers.concord]\ncommand = "concord-mcp"\n[mcp_servers.concord.tools]\nx = 1\n',
      'mcp_servers.concord.command = "node"\n',
      'mcp_servers.concord.command = "concord-mcp"\n',
      '[mcp_servers]\nconcord.command = "concord-mcp"\n',
      '[mcp_servers]\nconcord = { command = "node" }\n',
      'mcp_servers = { concord = { command = "node" } }\n',
      '[mcp_servers."concord"]\ncommand = "node"\n',
    ];
    for (const entry of entries) {
      expect(hasUserGrokMcpServer(entry)).toBe(true);
    }
  });
});

describe('a server whose quoted name contains a dot', () => {
  it('is not mistaken for Concord, so its table survives', () => {
    const other = '[mcp_servers."concord.env"]\ncommand = "other"\n';
    expect(hasGrokMcpServer(other)).toBe(false);
    expect(removeGrokMcpServer(other)).toBe(other.trimEnd());
    expect(upsertGrokMcpServer(other)).toContain('command = "other"');
  });
});

describe('isConcordWrittenEntry', () => {
  it("accepts the Windows .cmd command only when the entry is Junie's", () => {
    expect(
      isConcordWrittenEntry({
        command: `${CONCORD_SERVER_COMMAND}.cmd`,
        env: { CONCORD_AGENT_KIND: 'junie' },
      }),
    ).toBe(true);
    expect(
      isConcordWrittenEntry({
        command: `${CONCORD_SERVER_COMMAND}.cmd`,
        env: { CONCORD_REPO_ROOT: 'C:/work/app' },
      }),
    ).toBe(false);
    expect(
      isConcordWrittenEntry({
        command: `${CONCORD_SERVER_COMMAND}.cmd`,
        env: { CONCORD_AGENT_KIND: 'cursor' },
      }),
    ).toBe(false);
    expect(isConcordWrittenEntry({ command: `${CONCORD_SERVER_COMMAND}.cmd` })).toBe(false);
  });
});

describe('removeGlobalCursorConcord', () => {
  it('does not fall back to the real home in an isolated environment', () => {
    expect(removeGlobalCursorConcord({})).toBeUndefined();
  });

  it('leaves a hand-written Cursor entry that uses concord-mcp.cmd untouched', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    const existing = {
      mcpServers: {
        concord: {
          command: 'concord-mcp.cmd',
          env: { CONCORD_REPO_ROOT: 'C:/work/app' },
        },
      },
    };
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);

    expect(removeGlobalCursorConcord({ HOME: home })).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(existing);
  });

  it("removes a .cmd entry that carries Junie's kind marker", () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    const existing = {
      mcpServers: {
        other: { command: 'other' },
        concord: {
          command: 'concord-mcp.cmd',
          env: { CONCORD_AGENT_KIND: 'junie' },
        },
      },
    };
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);

    expect(removeGlobalCursorConcord({ HOME: home })).toBe(path);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      mcpServers: { other: { command: 'other' } },
    });
  });

  it('removes only the shadowing global Concord server', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    const existing = {
      telemetry: false,
      mcpServers: {
        other: { command: 'other-server', args: ['--flag'] },
        concord: { command: 'npx', args: ['-y', '@concord-ai/concord-mcp@latest'] },
      },
    };
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);

    expect(removeGlobalCursorConcord({ HOME: home })).toBe(path);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      telemetry: false,
      mcpServers: { other: existing.mcpServers.other },
    });
    expect(removeGlobalCursorConcord({ HOME: home })).toBeUndefined();
  });

  it("keeps a user's own concord server that uses a different command", () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    const mine = { command: 'my-own-concord', args: ['--custom'] };
    const existing = {
      telemetry: false,
      mcpServers: { other: { command: 'other' }, concord: mine },
    };
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);

    expect(removeGlobalCursorConcord({ HOME: home })).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(existing);
  });

  it('keeps a custom server whose path merely contains the package name', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    const mine = { command: 'node', args: ['/opt/@concord-ai/concord-mcp-wrapper/server.js'] };
    const existing = { mcpServers: { concord: mine } };
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);

    expect(removeGlobalCursorConcord({ HOME: home })).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(existing);
  });

  it('removes an entry pinned to a version of the published package', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    const existing = {
      mcpServers: {
        concord: { command: 'npx', args: ['-y', '@concord-ai/concord-mcp@0.9.1'] },
      },
    };
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);

    expect(removeGlobalCursorConcord({ HOME: home })).toBe(path);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ mcpServers: {} });
  });

  it('keeps an entry whose arguments are not all strings', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    const existing = { mcpServers: { concord: { command: 'npx', args: ['-y', 42] } } };
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);

    expect(removeGlobalCursorConcord({ HOME: home })).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(existing);
  });

  it('removes an entry that points at the published package under another name', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    const existing = {
      mcpServers: {
        concord: { command: 'bunx', args: ['@concord-ai/concord-mcp@latest'] },
      },
    };
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, `${JSON.stringify(existing, null, 2)}\n`);

    expect(removeGlobalCursorConcord({ HOME: home })).toBe(path);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ mcpServers: {} });
  });

  it('leaves malformed global Cursor config untouched', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-home-'));
    const path = join(home, '.cursor', 'mcp.json');
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(path, '{ broken\n');

    expect(() => removeGlobalCursorConcord({ HOME: home })).toThrow(McpConfigParseError);
    expect(readFileSync(path, 'utf8')).toBe('{ broken\n');
  });
});

describe('hasGrokMcpServer', () => {
  it('recognises every TOML spelling of a Concord registration, and nothing else', () => {
    for (const toml of [
      '[mcp_servers.concord]\ncommand = "x"',
      "[ mcp_servers . 'concord' ]\ncommand = 'x'",
      '[mcp_servers.concord.env]\nA = "1"',
      '[mcp_servers]\nconcord = { command = "x" }',
      'mcp_servers.concord.command = "x"',
      'mcp_servers = { concord = { command = "x" } }',
      'mcp_servers = { other = { command = "y" }, "concord" = { command = "x" } }',
      'mcp_servers = { concord.command = "x" }',
    ]) {
      expect(hasGrokMcpServer(toml)).toBe(true);
    }
    for (const toml of [
      '[mcp_servers.concordx]\ncommand = "x"',
      '[mcp_servers]\nconcord_x = { command = "x" }',
      '[other]\nconcord = { command = "x" }',
      '# [mcp_servers.concord]',
      'prompt = """\n[mcp_servers.concord]\n"""',
      'mcp_servers = { other = { concord = "x" } }',
      'mcp_servers = { other = "concord = 1" }',
    ]) {
      expect(hasGrokMcpServer(toml)).toBe(false);
    }
  });
});

describe('Qwen Code registration', () => {
  it('keeps existing settings, pins the qwen agent kind, and reruns unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-qwen-'));
    const settingsPath = join(root, '.qwen', 'settings.json');
    mkdirSync(join(root, '.qwen'), { recursive: true });
    writeFileSync(
      settingsPath,
      '{"theme":"dark","mcpServers":{"other":{"command":"other-server"}}}\n',
    );

    installMcpConfigs(root);
    const first = readFileSync(settingsPath, 'utf8');
    installMcpConfigs(root);
    expect(readFileSync(settingsPath, 'utf8')).toBe(first);

    const settings = z
      .object({
        theme: z.string(),
        mcpServers: z.object({
          other: z.object({ command: z.string() }),
          concord: z.object({ env: z.object({ CONCORD_AGENT_KIND: z.string() }) }),
        }),
      })
      .parse(JSON.parse(first));
    expect(settings.theme).toBe('dark');
    expect(settings.mcpServers.other.command).toBe('other-server');
    expect(settings.mcpServers.concord.env.CONCORD_AGENT_KIND).toBe('qwen');
  });
});

describe('grok config with an array table after the Concord table', () => {
  const sources = '[[marketplace.sources]]\nname = "team plugins"';
  const existing = `[mcp_servers.concord]\ncommand = "concord-mcp"\nargs = []\n\n${sources}\n`;

  it('keeps it when Concord is registered again', () => {
    expect(upsertGrokMcpServer(existing)).toContain(sources);
  });

  it('keeps it when Concord is removed', () => {
    expect(removeGrokMcpServer(existing)).toContain(sources);
  });
});

describe('grok ownership of a Concord array table', () => {
  const owned = upsertGrokMcpServer(undefined);
  const custom = '[[mcp_servers.concord.custom]]\nname = "keep me"';

  it("counts an array table under Concord's server as the user's", () => {
    expect(hasUserGrokMcpServer(`${owned}\n[ui]\ntheme = "dark"\n\n${custom}\n`)).toBe(true);
  });

  it('does not read a quoted key holding a bracket as a Concord table', () => {
    expect(
      hasUserGrokMcpServer(`${owned}\n[mcp_servers."concord]backup"]\ncommand = "other"\n`),
    ).toBe(false);
  });
});
