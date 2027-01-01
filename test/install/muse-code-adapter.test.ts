import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { writeFakeVersion } from '../helpers/fake-command.js';
import {
  installGlobalAdapters,
  statusGlobalAdapters,
  uninstallGlobalAdapters,
} from '../../src/install/adapters/index.js';

const LASTING = (): boolean => false;

describe('Muse Code global adapter', () => {
  it('installs Muse Code config and reports adapter status', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-muse-home-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'muse', '1.2.1');

    const env = { HOME: home, PATH: bin };
    const reportBefore = statusGlobalAdapters(env);
    expect(reportBefore.find((entry) => entry.harness === 'muse-code')).toMatchObject({
      detected: true,
      status: 'action_required',
    });

    const report = installGlobalAdapters(import.meta.url, env, undefined, LASTING);
    expect(report.find((entry) => entry.harness === 'muse-code')).toMatchObject({
      status: 'installed',
      capabilities: ['pull', 'busy'],
    });

    const settingsPath = join(home, '.config', 'muse', 'settings.json');
    expect(existsSync(settingsPath)).toBe(true);
    const text = readFileSync(settingsPath, 'utf8');
    expect(text).toContain('mcpServers');
    expect(text).toContain('concord-mcp');

    const uninstallReport = uninstallGlobalAdapters(env);
    expect(uninstallReport.find((entry) => entry.harness === 'muse-code')).toMatchObject({
      status: 'action_required',
    });
    expect(existsSync(settingsPath)).toBe(false);
  });

  it('does not install Muse Code config below the supported version', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-muse-old-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'muse', '1.2.0');

    const env = { HOME: home, PATH: bin };
    const report = installGlobalAdapters(import.meta.url, env, undefined, LASTING);
    expect(report.find((entry) => entry.harness === 'muse-code')).toMatchObject({
      status: 'unsupported_version',
      capabilities: [],
    });

    expect(existsSync(join(home, '.config', 'muse', 'settings.json'))).toBe(false);
  });

  it('finishes global uninstall when Muse Code settings.json is malformed', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-muse-malformed-'));
    const env = { HOME: home };
    const settingsPath = join(home, '.config', 'muse', 'settings.json');
    mkdirSync(dirname(settingsPath), { recursive: true });
    const broken = '{ malformed json';
    writeFileSync(settingsPath, broken);

    const report = uninstallGlobalAdapters(env);
    expect(report).toBeDefined();
    expect(readFileSync(settingsPath, 'utf8')).toBe(broken);
  });
});
