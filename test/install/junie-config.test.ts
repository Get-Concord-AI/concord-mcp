import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { installJunieMcpConfig } from '../../src/install/junie-config.js';

const entrySchema = z.object({
  mcpServers: z.object({
    concord: z.object({
      env: z.record(z.string(), z.string()).optional(),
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
});
