import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { statusJunie } from '../../src/install/adapters/junie.js';

const emptyHome = (): NodeJS.ProcessEnv => ({
  HOME: mkdtempSync(join(tmpdir(), 'concord-junie-home-')),
});

describe('statusJunie', () => {
  it('reports not_detected without reading config when Junie is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-junie-status-'));
    // A folder where the config file should be would throw if it were read.
    mkdirSync(join(root, '.junie', 'mcp', 'mcp.json'), { recursive: true });
    expect(statusJunie(undefined, root, emptyHome()).status).toBe('not_detected');
  });

  it('reports unreadable config instead of throwing', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-junie-status-'));
    mkdirSync(join(root, '.junie', 'mcp', 'mcp.json'), { recursive: true });
    const report = statusJunie('/usr/bin/junie', root, emptyHome());
    expect(report.status).toBe('action_required');
    expect(report.detail).toContain('could not be read');
  });

  it('reports action_required when no config registers Concord', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-junie-status-'));
    expect(statusJunie('/usr/bin/junie', root, emptyHome()).status).toBe('action_required');
  });

  it('reports installed with busy-only capabilities when the project config registers Concord', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-junie-status-'));
    mkdirSync(join(root, '.junie', 'mcp'), { recursive: true });
    writeFileSync(
      join(root, '.junie', 'mcp', 'mcp.json'),
      `${JSON.stringify({ mcpServers: { concord: { command: 'concord-mcp' } } })}\n`,
    );
    const report = statusJunie('/usr/bin/junie', root, emptyHome());
    expect(report.status).toBe('installed');
    expect(report.capabilities).toEqual(['pull', 'busy']);
  });

  it('accepts the user-scoped config written by global mode', () => {
    const env = emptyHome();
    mkdirSync(join(env['HOME'] ?? '', '.junie', 'mcp'), { recursive: true });
    writeFileSync(
      join(env['HOME'] ?? '', '.junie', 'mcp', 'mcp.json'),
      `${JSON.stringify({ mcpServers: { concord: { command: 'concord-mcp' } } })}\n`,
    );
    const root = mkdtempSync(join(tmpdir(), 'concord-junie-status-'));
    expect(statusJunie('/usr/bin/junie', root, env).status).toBe('installed');
  });
});
