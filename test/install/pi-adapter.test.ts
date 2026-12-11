import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentIdForSession, resolveServerIdentity } from '../../src/domain/identity.js';
import {
  installAdapter,
  statusAdapter,
  uninstallGlobalAdapters,
} from '../../src/install/adapters/index.js';
import { linkTarget } from '../../src/install/adapters/links.js';
import { writeFakeVersion } from '../helpers/fake-command.js';

describe('Pi session adapter', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'concord-pi-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    env = { HOME: home, PATH: bin, PI_CODING_AGENT_DIR: '~/alternate' };
    writeFakeVersion(bin, 'pi', '1.5.2');
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const install = () => {
    installAdapter('pi', import.meta.url, env, () => false);
  };
  const status = () => statusAdapter('pi', env, home, import.meta.url, () => false);

  it('links the packaged extension in the Pi agent directory and removes its own link', () => {
    expect(status()).toMatchObject({ status: 'action_required', capabilities: [] });
    install();
    install();
    const target = join(home, 'alternate', 'extensions', 'concord-relay');
    expect(status()).toMatchObject({ status: 'installed', installedPath: target });
    expect(existsSync(join(target, 'index.js'))).toBe(true);
    uninstallGlobalAdapters(env);
    expect(existsSync(target)).toBe(false);
  });

  it('reports an old release without installing an extension it cannot run', () => {
    writeFakeVersion(join(home, 'bin'), 'pi', '1.4.0');
    install();
    expect(status()).toMatchObject({ status: 'unsupported_version', capabilities: [] });
    expect(existsSync(linkTarget('pi', env))).toBe(false);
  });

  it('preserves an unrelated user extension', () => {
    const target = linkTarget('pi', env);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'index.js'), 'personal extension');
    expect(install).toThrow(/Refusing to replace/u);
    uninstallGlobalAdapters(env);
    expect(readFileSync(join(target, 'index.js'), 'utf8')).toBe('personal extension');
  });

  it('registers one server per native session and discards outer harness bindings', () => {
    const extension = new URL('../../plugin/pi/concord-relay/index.js', import.meta.url);
    const script = `
      import concord from ${JSON.stringify(extension.href)};
      const handlers = new Map();
      const registrations = [];
      concord({
        on: (event, handler) => handlers.set(event, handler),
        registerMcpServer: (name, config) => registrations.push({name, ...config}),
      });
      const start = (id) => handlers.get('session_start')({}, {
        mode: 'print', cwd: process.cwd(), sessionManager: { getSessionId: () => id },
      });
      await start('original');
      await start('original');
      await handlers.get('session_shutdown')();
      await start('fork');
      console.log(JSON.stringify(registrations));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, CONCORD_AGENT_ID: 'outer', CONCORD_REPO_ROOT: '/other' },
    });
    const registrations = z
      .array(z.object({ name: z.string(), env: z.record(z.string(), z.string()) }))
      .parse(JSON.parse(output));
    expect(registrations.map(({ env }) => env['CONCORD_PI_SESSION_ID'])).toEqual([
      'original',
      'fork',
    ]);
    for (const server of registrations) {
      expect(server.name).toBe('concord');
      expect(server.env).toMatchObject({
        CONCORD_AGENT_KIND: 'pi',
        CONCORD_AGENT_ID: '',
        CONCORD_REPO_ROOT: '',
      });
    }
  });

  it.each(['tui', 'rpc'])(
    'forwards only the active %s watcher with the bundled runtime',
    (mode) => {
      const fixture = fileURLToPath(new URL('../plugin/fixtures/pi-live.mjs', import.meta.url));
      execFileSync(process.execPath, [fixture, home, mode], {
        env: { ...process.env, PATH: '' },
        timeout: 10_000,
      });
    },
  );

  it('binds only a tagged Pi server to the current Pi session', () => {
    const binding = { CONCORD_PI_SESSION_ID: 'session-a' };
    expect(resolveServerIdentity(binding)).toBeUndefined();
    const tagged = { ...binding, CONCORD_AGENT_KIND: 'pi', CLAUDE_CODE_SESSION_ID: 'outer' };
    expect(resolveServerIdentity(tagged)?.agentId).toBe(agentIdForSession('pi', 'session-a'));
    expect(resolveServerIdentity({ ...tagged, CONCORD_PI_SESSION_ID: 'session-b' })?.agentId).toBe(
      agentIdForSession('pi', 'session-b'),
    );
    expect(resolveServerIdentity({ ...tagged, CONCORD_AGENT_ID: 'chosen' })?.agentId).toBe(
      'chosen',
    );
  });
});
