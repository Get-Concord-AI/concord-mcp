import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { installJunieMcpConfig } from '../../src/install/junie-config.js';
import { junieServerCommand } from '../../src/install/mcp-config.js';

const entrySchema = z.object({
  mcpServers: z.object({
    concord: z.object({
      command: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
      disabled: z.boolean().optional(),
      timeout: z.number().optional(),
    }),
  }),
});

describe('installJunieMcpConfig', () => {
  it('neutralizes inherited harness project variables in the server env', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-config-'));
    installJunieMcpConfig({ HOME: home, USERPROFILE: home });

    const written: unknown = JSON.parse(
      readFileSync(join(home, '.junie', 'mcp', 'mcp.json'), 'utf8'),
    );
    const entry = entrySchema.parse(written).mcpServers.concord;
    // Blank is treated as unset everywhere Concord resolves a root, so the
    // override drops a CLAUDE_PROJECT_DIR inherited from the launching shell
    // and the MCP-roots correction is no longer skipped.
    expect(entry.env?.['CLAUDE_PROJECT_DIR']).toBe('');
    expect(entry.env?.['DEVIN_PROJECT_DIR']).toBe('');
    expect(entry.env?.['CONCORD_AGENT_KIND']).toBe('junie');
  });

  it('writes the command Junie can spawn on this platform', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-config-'));
    installJunieMcpConfig({ HOME: home, USERPROFILE: home });

    const written: unknown = JSON.parse(
      readFileSync(join(home, '.junie', 'mcp', 'mcp.json'), 'utf8'),
    );
    const entry = entrySchema.parse(written).mcpServers.concord;
    // Live-validated against Junie 26.12.1: the JVM client cannot spawn the
    // bare npm shim name on Windows (CreateProcess error=2) and connects only
    // through the concord-mcp.cmd batch shim.
    if (process.platform === 'win32') {
      expect(entry.command).toBe('concord-mcp.cmd');
    } else {
      expect(entry.command).toBe('concord-mcp');
    }
    expect(entry.command).toBe(junieServerCommand());
  });

  it('refreshes a Concord-owned entry while preserving client fields', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-config-'));
    const mcpDir = join(home, '.junie', 'mcp');
    mkdirSync(mcpDir, { recursive: true });
    writeFileSync(
      join(mcpDir, 'mcp.json'),
      `${JSON.stringify(
        {
          mcpServers: {
            concord: {
              command: 'concord-mcp',
              env: { CONCORD_AGENT_KIND: 'junie' },
              disabled: false,
              timeout: 30,
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    installJunieMcpConfig({ HOME: home, USERPROFILE: home });

    const written: unknown = JSON.parse(readFileSync(join(mcpDir, 'mcp.json'), 'utf8'));
    const entry = entrySchema.parse(written).mcpServers.concord;
    expect(entry.command).toBe(junieServerCommand());
    expect(entry.disabled).toBe(false);
    expect(entry.timeout).toBe(30);
    expect(entry.env?.['CONCORD_AGENT_KIND']).toBe('junie');
    expect(entry.env?.['CLAUDE_PROJECT_DIR']).toBe('');
    expect(entry.env?.['DEVIN_PROJECT_DIR']).toBe('');
  });

  it('leaves a custom user-owned concord entry untouched', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-config-'));
    const mcpDir = join(home, '.junie', 'mcp');
    mkdirSync(mcpDir, { recursive: true });
    const existing = `${JSON.stringify(
      {
        mcpServers: {
          concord: {
            command: 'my-custom-concord',
            args: ['--custom-flag'],
            env: { CUSTOM_VAR: '1' },
          },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(mcpDir, 'mcp.json'), existing);

    installJunieMcpConfig({ HOME: home, USERPROFILE: home });

    expect(readFileSync(join(mcpDir, 'mcp.json'), 'utf8')).toBe(existing);
  });
});
