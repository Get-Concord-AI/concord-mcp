import { installGooseMcpConfig } from '../../src/install/goose-config.js';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { writeFakeCommand, writeFakeVersion } from '../helpers/fake-command.js';
import { writeFakeKilo } from '../helpers/fake-kilo.js';
import { recordedInvocations, writeFakeOpencode } from '../helpers/fake-opencode.js';
import { jsonValueSchema, type JsonObject } from '../../src/install/json-value.js';

import { parseJsoncObject } from '../../src/install/jsonc-edit.js';
import {
  devinSupportsDedicatedMcpConfig,
  installGlobalAdapters,
  statusGlobalAdapters,
  uninstallGlobalAdapters,
  versionTuple,
} from '../../src/install/adapters/index.js';

// Links into this checkout count as lasting even when it lives under /tmp.
const LASTING = (): boolean => false;

describe('global harness adapters', () => {
  it('accepts Devin versions with dedicated MCP config support only', () => {
    expect(devinSupportsDedicatedMcpConfig('Devin CLI v3000.3')).toBe(true);
    expect(devinSupportsDedicatedMcpConfig('Devin CLI v3000.3.1')).toBe(true);
    expect(devinSupportsDedicatedMcpConfig('Devin CLI v3000.2.99')).toBe(false);
    expect(devinSupportsDedicatedMcpConfig('unknown version')).toBe(false);
  });

  it('reports older Devin CLI versions as unsupported and skips their MCP config', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-devin-old-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'devin', 'Devin CLI v3000.2.9');

    const report = installGlobalAdapters(
      import.meta.url,
      { HOME: home, PATH: bin },
      undefined,
      LASTING,
    );

    expect(report.find((entry) => entry.harness === 'devin')).toMatchObject({
      detected: true,
      status: 'unsupported_version',
      capabilities: [],
    });
    expect(existsSync(join(home, '.config', 'devin', 'mcp_config.json'))).toBe(false);
  });

  it('installs Devin MCP config and reports supported CLI versions as ready', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-devin-current-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'devin', 'Devin CLI v3000.3');

    const report = installGlobalAdapters(
      import.meta.url,
      { HOME: home, PATH: bin },
      undefined,
      LASTING,
    );

    expect(report.find((entry) => entry.harness === 'devin')).toMatchObject({
      detected: true,
      status: 'installed',
    });
    expect(readFileSync(join(home, '.config', 'devin', 'mcp_config.json'), 'utf8')).toContain(
      'concord-mcp',
    );
    expect(readFileSync(join(home, '.config', 'devin', 'config.json'), 'utf8')).toContain(
      'concord hook devin-session-start',
    );
    writeFileSync(join(home, '.config', 'devin', 'config.json'), '{}');
    expect(
      statusGlobalAdapters({ HOME: home, PATH: bin }).find((entry) => entry.harness === 'devin'),
    ).toMatchObject({ status: 'action_required', capabilities: [] });
  });

  it('runs Devin shims from paths containing spaces when checking the version', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-devin-spaces-'));
    const bin = join(home, 'Jane Doe bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'devin', 'Devin CLI v3000.3');

    const report = installGlobalAdapters(
      import.meta.url,
      { HOME: home, PATH: bin },
      undefined,
      LASTING,
    );

    const devin = report.find((entry) => entry.harness === 'devin');
    expect(devin?.status).toBe('installed');
    expect(devin?.capabilities).toContain('pull');
  });

  it('installs every detected file-based adapter independently', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-adapters-home-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    for (const [executable, version] of [
      ['claude', '2.1.223'],
      ['cursor', '3.13.10'],
      ['gemini', '0.55.1'],
    ]) {
      writeFakeVersion(bin, executable ?? 'missing', version ?? '0.0.0');
    }
    const env = { HOME: home, PATH: bin };

    const report = installGlobalAdapters(import.meta.url, env, undefined, LASTING);

    expect(report.find((entry) => entry.harness === 'claude-code')?.status).toBe('installed');
    expect(report.find((entry) => entry.harness === 'gemini')?.status).toBe('installed');
    expect(report.find((entry) => entry.harness === 'cursor')?.status).toBe('installed');
    expect(existsSync(join(home, '.gemini', 'extensions', 'concord-relay'))).toBe(true);
    expect(existsSync(join(home, '.concord', 'adapters.json'))).toBe(true);
    const cursorHooks = readFileSync(join(home, '.cursor', 'hooks.json'), 'utf8');
    expect(cursorHooks).toContain('cursor-hook.mjs\\" session-start');
    expect(cursorHooks).toContain('cursor-hook.mjs\\" stop');
  });

  it('merges Cursor receiver hooks without replacing user hooks', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-hooks-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'cursor', '3.13.10');
    const configPath = join(home, '.cursor', 'hooks.json');
    mkdirSync(join(home, '.cursor'));
    writeFileSync(
      configPath,
      `${JSON.stringify({
        version: 1,
        hooks: { stop: [{ command: 'node /tmp/user-stop.mjs', timeout: 3 }] },
      })}\n`,
    );

    installGlobalAdapters(import.meta.url, { HOME: home, PATH: bin }, undefined, LASTING);
    installGlobalAdapters(import.meta.url, { HOME: home, PATH: bin }, undefined, LASTING);

    const installedConfig = readFileSync(configPath, 'utf8');
    expect(installedConfig).toContain('node /tmp/user-stop.mjs');
    expect(installedConfig.split('cursor-hook.mjs\\" stop')).toHaveLength(2);
  });

  it('turns a drained Cursor message into a stop follow-up', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-cursor-receiver-'));
    mkdirSync(join(root, '.concord'));
    writeFileSync(join(root, '.concord', 'concord.db'), '');
    const drained = [
      {
        messageId: 'msg-1',
        senderAgentId: 'gemini:peer',
        taskId: 'TASK-1',
        content: 'hello cursor',
      },
    ];
    const fakeConcord = writeFakeCommand(
      root,
      'fake-concord',
      `if (process.argv[3] === 'drain') process.stdout.write(${JSON.stringify(JSON.stringify(drained))});\n`,
    );

    const hook = join(process.cwd(), 'plugin', 'cursor', 'concord-relay', 'cursor-hook.mjs');
    const result = spawnSync(process.execPath, [hook, 'stop'], {
      cwd: root,
      env: {
        ...process.env,
        CONCORD_EXECUTABLE: fakeConcord,
        CONCORD_CURSOR_DISABLE_HEARTBEAT: '1',
      },
      input: JSON.stringify({ conversation_id: 'cursor-conversation', workspace_roots: [root] }),
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      followup_message: '[concord from gemini:peer id=msg-1 task=TASK-1]\nhello cursor',
    });
  });

  it('marks Cursor stop follow-ups that expect no reply with no-reply-needed', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-cursor-no-reply-'));
    mkdirSync(join(root, '.concord'));
    writeFileSync(join(root, '.concord', 'concord.db'), '');
    const drained = [
      {
        messageId: 'msg-reply',
        senderAgentId: 'claude-code:peer',
        taskId: 'TASK-1',
        content: 'Yes, go ahead.',
        expectsReply: false,
      },
      {
        messageId: 'msg-prompt',
        senderAgentId: 'claude-code:peer',
        taskId: 'TASK-1',
        content: 'Can you share the schema?',
        expectsReply: true,
      },
    ];
    const fakeConcord = writeFakeCommand(
      root,
      'fake-concord',
      `if (process.argv[3] === 'drain') process.stdout.write(${JSON.stringify(JSON.stringify(drained))});\n`,
    );

    const hook = join(process.cwd(), 'plugin', 'cursor', 'concord-relay', 'cursor-hook.mjs');
    const result = spawnSync(process.execPath, [hook, 'stop'], {
      cwd: root,
      env: {
        ...process.env,
        CONCORD_EXECUTABLE: fakeConcord,
        CONCORD_CURSOR_DISABLE_HEARTBEAT: '1',
      },
      input: JSON.stringify({ conversation_id: 'cursor-conversation', workspace_roots: [root] }),
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      followup_message:
        '[concord from claude-code:peer id=msg-reply task=TASK-1 no-reply-needed]\nYes, go ahead.\n\n' +
        '[concord from claude-code:peer id=msg-prompt task=TASK-1]\nCan you share the schema?',
    });
  });

  it('reports monitor/controller quality separately from installation', () => {
    const report = statusGlobalAdapters({ HOME: mkdtempSync(join(tmpdir(), 'concord-empty-')) });

    expect(report.map((entry) => entry.monitor)).toEqual([
      'native-monitor',
      'managed-controller',
      'harness-monitor',
      'harness-monitor',
      'harness-monitor',
      'harness-monitor',
      'managed-controller',
      'harness-monitor',
      'harness-monitor',
      'managed-controller',
      'harness-monitor',
      'managed-controller',
      'harness-monitor',
      'harness-monitor',
      'harness-monitor',
      'harness-monitor',
      'harness-monitor',
      'harness-monitor',
      'harness-monitor',
    ]);
  });

  it('registers Concord in Amp user settings, reports it, and removes only its entry', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-amp-adapter-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'amp', '0.0.1');
    const env = { HOME: home, PATH: bin };
    const settings = join(home, '.config', 'amp', 'settings.json');
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, '{\n  // mine\n  "amp.notifications.enabled": false\n}\n');
    const find = (report: ReturnType<typeof statusGlobalAdapters>) =>
      report.find((entry) => entry.harness === 'amp');

    expect(find(statusGlobalAdapters(env))).toMatchObject({
      detected: true,
      status: 'action_required',
    });
    const installed = find(installGlobalAdapters(import.meta.url, env, undefined, LASTING));

    expect(installed).toMatchObject({
      detected: true,
      status: 'installed',
      capabilities: ['pull', 'busy'],
      installedPath: settings,
    });
    expect(readFileSync(settings, 'utf8')).toContain('// mine');
    expect(find(uninstallGlobalAdapters(env))?.status).toBe('action_required');
    const after = readFileSync(settings, 'utf8');
    expect(after).toContain('// mine');
    expect(parseJsoncObject(after)).toEqual({
      'amp.notifications.enabled': false,
      'amp.mcpServers': {},
    });
  });

  it('leaves Amp alone when neither the CLI nor its config directory exists', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-amp-absent-'));
    const env = { HOME: home, PATH: join(home, 'empty') };
    const report = installGlobalAdapters(import.meta.url, env, undefined, LASTING);

    expect(report.find((entry) => entry.harness === 'amp')).toMatchObject({
      detected: false,
      status: 'not_detected',
    });
    expect(existsSync(join(home, '.config', 'amp'))).toBe(false);
  });

  it('installs OpenClaw for an existing state directory without a CLI on PATH', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-openclaw-adapter-'));
    const env = { HOME: home, PATH: join(home, 'empty') };
    try {
      mkdirSync(join(home, '.openclaw'));
      const find = (report: ReturnType<typeof statusGlobalAdapters>) =>
        report.find((entry) => entry.harness === 'openclaw');
      expect(find(statusGlobalAdapters(env))?.status).toBe('action_required');
      expect(find(installGlobalAdapters(import.meta.url, env))).toMatchObject({
        status: 'installed',
        capabilities: ['pull', 'busy'],
      });
      expect(find(uninstallGlobalAdapters(env))?.status).toBe('action_required');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('accepts Gemini completion injection set in the user settings', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-gemini-home-'));
    const project = mkdtempSync(join(tmpdir(), 'concord-gemini-project-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'gemini', '0.55.1');
    const env = { HOME: home, PATH: bin };
    installGlobalAdapters(import.meta.url, env, undefined, LASTING);
    const geminiStatus = (): string | undefined =>
      statusGlobalAdapters(env, project, undefined, LASTING).find(
        (entry) => entry.harness === 'gemini',
      )?.status;

    expect(geminiStatus()).toBe('action_required');

    mkdirSync(join(home, '.gemini'), { recursive: true });
    writeFileSync(
      join(home, '.gemini', 'settings.json'),
      `${JSON.stringify({
        tools: { shell: { backgroundCompletionBehavior: 'inject' } },
        experimental: { modelSteering: true },
      })}\n`,
    );

    expect(geminiStatus()).toBe('installed');
  });

  describe('OpenCode', () => {
    function opencodeEnv(version = '2.2.3') {
      const home = mkdtempSync(join(tmpdir(), 'concord-oc-home-'));
      const bin = join(home, 'bin');
      mkdirSync(bin);
      writeFakeOpencode(bin);
      const log = join(home, 'calls.log');
      return {
        home,
        log,
        env: { HOME: home, PATH: bin, FAKE_OC_LOG: log, FAKE_OC_VERSION: version },
      };
    }
    const opencodeReport = (env: NodeJS.ProcessEnv) =>
      statusGlobalAdapters(env, undefined, undefined, LASTING).find(
        (entry) => entry.harness === 'opencode',
      );

    it('is not detected without an OpenCode CLI', () => {
      const env = { HOME: mkdtempSync(join(tmpdir(), 'concord-empty-')), PATH: '' };

      expect(opencodeReport(env)).toMatchObject({ detected: false, status: 'not_detected' });
    });

    it('rejects OpenCode releases before 2.0', () => {
      const { env } = opencodeEnv('1.19.0');

      expect(opencodeReport(env)).toMatchObject({
        detected: true,
        status: 'unsupported_version',
        capabilities: [],
      });
    });

    it('needs setup until Concord is registered, and reports launcher capabilities after', () => {
      const { home, env } = opencodeEnv();
      expect(opencodeReport(env)).toMatchObject({ status: 'action_required', capabilities: [] });

      const mcp = join(home, 'mcp.json');
      writeFileSync(
        mcp,
        JSON.stringify({ data: [{ name: 'concord', status: { status: 'connected' } }] }),
      );
      expect(opencodeReport({ ...env, FAKE_OC_MCP: mcp })).toMatchObject({
        status: 'installed',
        capabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
      });
    });

    it('does not start a stopped OpenCode service to check registration', () => {
      const { env, log } = opencodeEnv();

      expect(opencodeReport({ ...env, FAKE_OC_SERVICE: 'stopped' })).toMatchObject({
        detected: true,
        status: 'action_required',
        capabilities: [],
      });
      expect(recordedInvocations(log).filter((call) => call[0] === 'api')).toEqual([]);
    });

    it('registers Concord through `opencode mcp add` when adapters are installed', () => {
      const { env, log } = opencodeEnv();

      installGlobalAdapters(import.meta.url, env, undefined, LASTING);

      expect(recordedInvocations(log)).toContainEqual([
        'mcp',
        'add',
        '--global',
        '--env',
        'CONCORD_AGENT_KIND=opencode',
        'concord',
        '--',
        'concord-mcp',
      ]);
    });

    it('does not touch an unsupported OpenCode', () => {
      const { env, log } = opencodeEnv('1.19.0');

      installGlobalAdapters(import.meta.url, env, undefined, LASTING);

      expect(recordedInvocations(log).filter((call) => call[0] === 'mcp')).toEqual([]);
    });
  });

  describe('Kilo', () => {
    function kiloEnv(version = '7.8.27') {
      const home = mkdtempSync(join(tmpdir(), 'concord-kilo-home-'));
      const bin = join(home, 'bin');
      mkdirSync(bin);
      writeFakeKilo(bin);
      const log = join(home, 'calls.log');
      return {
        home,
        log,
        env: { HOME: home, PATH: bin, FAKE_KILO_LOG: log, FAKE_KILO_VERSION: version },
      };
    }
    const kiloReport = (env: NodeJS.ProcessEnv) =>
      statusGlobalAdapters(env, undefined, undefined, LASTING).find(
        (entry) => entry.harness === 'kilo',
      );
    const writeKiloConfig = (home: string, mcp: JsonObject) => {
      const dir = join(home, '.config', 'kilo');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'kilo.jsonc'), `${JSON.stringify({ mcp }, null, 2)}\n`);
    };

    it('is not detected without a Kilo CLI', () => {
      const env = { HOME: mkdtempSync(join(tmpdir(), 'concord-empty-')), PATH: '' };

      expect(kiloReport(env)).toMatchObject({ detected: false, status: 'not_detected' });
    });

    it('rejects Kilo releases before 7.0', () => {
      const { env } = kiloEnv('6.9.9');

      expect(kiloReport(env)).toMatchObject({
        detected: true,
        status: 'unsupported_version',
        capabilities: [],
      });
    });

    it('rejects a Kilo CLI without the mcp subcommand', () => {
      const { env } = kiloEnv();

      expect(kiloReport({ ...env, FAKE_KILO_NO_MCP: '1' })).toMatchObject({
        detected: true,
        status: 'unsupported_version',
        capabilities: [],
      });
    });

    it('needs setup until Concord is registered, then reports pull-only capabilities', () => {
      const { home, env } = kiloEnv();
      expect(kiloReport(env)).toMatchObject({ status: 'action_required', capabilities: [] });

      writeKiloConfig(home, {
        concord: {
          type: 'local',
          command: ['concord-mcp'],
          environment: { CONCORD_AGENT_KIND: 'kilo' },
        },
      });
      expect(kiloReport(env)).toMatchObject({
        status: 'installed',
        capabilities: ['pull', 'busy'],
      });
    });

    it('does not count a disabled or foreign concord entry', () => {
      const { home, env } = kiloEnv();
      writeKiloConfig(home, {
        concord: { type: 'local', command: ['concord-mcp'], enabled: false },
      });
      expect(kiloReport(env)).toMatchObject({ status: 'action_required' });

      writeKiloConfig(home, { concord: { type: 'local', command: ['not-concord'] } });
      expect(kiloReport(env)).toMatchObject({ status: 'action_required' });
    });

    it('names the conflicting config file when a foreign concord entry wins', () => {
      const { home, env } = kiloEnv();
      writeKiloConfig(home, { concord: { type: 'local', command: ['mine'] } });

      expect(kiloReport(env)).toMatchObject({ status: 'action_required' });
      expect(kiloReport(env)?.detail ?? '').toContain('did not write');
    });

    it('rejects a Kilo whose mcp add lacks the non-interactive --env form', () => {
      const { env } = kiloEnv();

      expect(kiloReport({ ...env, FAKE_KILO_NO_ADD_ENV: '1' })).toMatchObject({
        detected: true,
        status: 'unsupported_version',
        capabilities: [],
      });
    });

    it('does not run `kilo mcp add` when a concord entry already exists', () => {
      const { home, env, log } = kiloEnv();
      writeKiloConfig(home, {
        concord: {
          type: 'local',
          command: ['concord-mcp'],
          environment: { CONCORD_AGENT_KIND: 'kilo' },
        },
      });

      installGlobalAdapters(import.meta.url, env, undefined, LASTING);

      const adds = recordedInvocations(log).filter(
        (call) => call[0] === 'mcp' && call[1] === 'add' && call[2] !== '--help',
      );
      expect(adds).toEqual([]);
    });

    it('does not run `kilo mcp add` over a foreign concord entry', () => {
      const { home, env, log } = kiloEnv();
      writeKiloConfig(home, { concord: { type: 'local', command: ['mine'] } });

      installGlobalAdapters(import.meta.url, env, undefined, LASTING);

      const adds = recordedInvocations(log).filter(
        (call) => call[0] === 'mcp' && call[1] === 'add' && call[2] !== '--help',
      );
      expect(adds).toEqual([]);
    });

    it('does not run `kilo mcp add` over a bare enabled:false opt-out', () => {
      const { home, env, log } = kiloEnv();
      writeKiloConfig(home, { concord: { enabled: false } });

      installGlobalAdapters(import.meta.url, env, undefined, LASTING);

      const adds = recordedInvocations(log).filter(
        (call) => call[0] === 'mcp' && call[1] === 'add' && call[2] !== '--help',
      );
      expect(adds).toEqual([]);
    });

    it('registers Concord through `kilo mcp add` when adapters are installed', () => {
      const { env, log } = kiloEnv();

      installGlobalAdapters(import.meta.url, env, undefined, LASTING);

      expect(recordedInvocations(log)).toContainEqual([
        'mcp',
        'add',
        'concord',
        '--env',
        'CONCORD_AGENT_KIND=kilo',
        '--',
        'concord-mcp',
      ]);
    });

    it('removes the Concord entry on uninstall and leaves other servers', () => {
      const { home, env } = kiloEnv();
      writeKiloConfig(home, {
        concord: {
          type: 'local',
          command: ['concord-mcp'],
          environment: { CONCORD_AGENT_KIND: 'kilo' },
        },
        probe: { type: 'local', command: ['node', 'probe.mjs'] },
      });
      expect(kiloReport(env)).toMatchObject({ status: 'installed' });

      uninstallGlobalAdapters(env);

      const raw: unknown = JSON.parse(
        readFileSync(join(home, '.config', 'kilo', 'kilo.jsonc'), 'utf8'),
      );
      const config = z.object({ mcp: z.record(z.string(), jsonValueSchema) }).parse(raw);
      expect(config.mcp['concord']).toBeUndefined();
      expect(config.mcp['probe']).toBeDefined();
      expect(kiloReport(env)).toMatchObject({ status: 'action_required' });
    });
  });

  it('requires Gemini completion injection in the current project', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-gemini-home-'));
    const project = mkdtempSync(join(tmpdir(), 'concord-gemini-project-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'gemini', '0.55.1');
    const env = { HOME: home, PATH: bin };
    installGlobalAdapters(import.meta.url, env, undefined, LASTING);

    expect(
      statusGlobalAdapters(env, project, undefined, LASTING).find(
        (entry) => entry.harness === 'gemini',
      ),
    ).toMatchObject({
      status: 'action_required',
      capabilities: ['pull', 'steer', 'busy'],
    });

    const settingsPath = join(project, '.gemini', 'settings.json');
    mkdirSync(join(project, '.gemini'));
    writeFileSync(
      settingsPath,
      `${JSON.stringify({
        tools: { shell: { backgroundCompletionBehavior: 'inject' } },
      })}\n`,
    );

    expect(
      statusGlobalAdapters(env, project, undefined, LASTING).find(
        (entry) => entry.harness === 'gemini',
      ),
    ).toMatchObject({
      status: 'action_required',
      capabilities: ['pull', 'steer', 'busy'],
    });

    writeFileSync(
      settingsPath,
      `${JSON.stringify({
        tools: { shell: { backgroundCompletionBehavior: 'inject' } },
        experimental: { modelSteering: true },
      })}\n`,
    );

    expect(
      statusGlobalAdapters(env, project, undefined, LASTING).find(
        (entry) => entry.harness === 'gemini',
      ),
    ).toMatchObject({
      status: 'installed',
      capabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    });
  });

  it('fails closed below the verified Cursor monitor baseline', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-old-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'cursor', '2.9.0');

    const report = statusGlobalAdapters({ HOME: home, PATH: bin });
    expect(report.find((entry) => entry.harness === 'cursor')).toMatchObject({
      status: 'unsupported_version',
      capabilities: [],
    });
  });

  it('reports an occupied harness target without stopping other adapters', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-adapters-occupied-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    for (const [executable, version] of [
      ['cursor', '3.13.10'],
      ['gemini', '0.55.1'],
    ]) {
      writeFakeVersion(bin, executable ?? 'missing', version ?? '0.0.0');
    }
    const occupied = join(home, '.cursor', 'extensions', 'get-concord-ai.concord-relay');
    mkdirSync(occupied, { recursive: true });
    writeFileSync(join(occupied, 'package.json'), '{"name":"someone-else"}');

    const report = installGlobalAdapters(
      import.meta.url,
      { HOME: home, PATH: bin },
      undefined,
      LASTING,
    );

    expect(report.find((entry) => entry.harness === 'cursor')?.status).toBe('error');
    expect(report.find((entry) => entry.harness === 'gemini')?.status).toBe('installed');
  });
  it('installs Goose config idempotently and preserves other extensions', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-goose-home-'));

    const gooseDir = join(home, '.config', 'goose');
    mkdirSync(gooseDir, { recursive: true });
    const configPath = join(gooseDir, 'config.yaml');

    writeFileSync(
      configPath,
      `extensions:
  developer:
    enabled: true
    type: builtin
    name: developer
`,
    );

    const env = { HOME: home };
    const repoRoot = join(home, 'project');

    installGooseMcpConfig(env);

    const installed = readFileSync(configPath, 'utf8');
    expect(installed).toContain('concord-relay');
    expect(installed).toContain('developer');
    expect(installed).not.toContain('CONCORD_REPO_ROOT');
    expect(installed).not.toContain(repoRoot);

    installGooseMcpConfig(env);

    const secondRun = readFileSync(configPath, 'utf8');
    const occurrences = secondRun.match(/concord-relay/g) ?? [];
    expect(occurrences).toHaveLength(2);
  });

  it('does not install Goose config below the supported version', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-goose-old-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);

    writeFakeVersion(bin, 'goose', '1.51.0');

    const env = { HOME: home, PATH: bin };

    const report = installGlobalAdapters(import.meta.url, env, undefined, LASTING);

    expect(report.find((entry) => entry.harness === 'goose')).toMatchObject({
      status: 'unsupported_version',
      capabilities: [],
    });

    expect(existsSync(join(home, '.config', 'goose', 'config.yaml'))).toBe(false);
  });
  it('does not overwrite a non-mapping extensions value', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-goose-invalid-'));

    const gooseDir = join(home, '.config', 'goose');
    mkdirSync(gooseDir, { recursive: true });
    const configPath = join(gooseDir, 'config.yaml');

    writeFileSync(
      configPath,
      `extensions:
  - existing-extension
`,
    );

    const env = { HOME: home };

    expect(() => {
      installGooseMcpConfig(env);
    }).toThrow('Goose extensions configuration must be a mapping.');

    const config = readFileSync(configPath, 'utf8');
    expect(config).toContain('- existing-extension');
  });

  it('detects and installs Antigravity global MCP config when agy is present', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-antigravity-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'agy', '1.0.0');

    const env = { HOME: home, PATH: bin };
    const report = installGlobalAdapters(import.meta.url, env, undefined, LASTING);

    expect(report.find((entry) => entry.harness === 'antigravity')).toMatchObject({
      status: 'installed',
      capabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    });

    const mcpConfig = readFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8');
    expect(mcpConfig).toContain('concord-mcp');
  });

  it('reports action_required when Antigravity is detected via ANTIGRAVITY_AGENT but unconfigured', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-antigravity-env-'));
    const env = { HOME: home, PATH: '', ANTIGRAVITY_AGENT: '1' };

    const report = statusGlobalAdapters(env);
    expect(report.find((entry) => entry.harness === 'antigravity')).toMatchObject({
      detected: true,
      status: 'action_required',
    });
  });

  it('reports not_detected when Antigravity is absent', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-antigravity-absent-'));
    const env = { HOME: home, PATH: '' };

    const report = statusGlobalAdapters(env);
    expect(report.find((entry) => entry.harness === 'antigravity')).toMatchObject({
      detected: false,
      status: 'not_detected',
    });
  });

  it('preserves custom concord server in Antigravity mcp_config.json on install and uninstall', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-antigravity-custom-'));
    const configDir = join(home, '.gemini', 'config');
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, 'mcp_config.json');
    const customConfig = JSON.stringify({
      mcpServers: {
        concord: {
          command: 'my-custom-concord',
          args: ['--custom'],
        },
      },
    });
    writeFileSync(configPath, customConfig);

    const env = { HOME: home, ANTIGRAVITY_AGENT: '1' };
    const installReport = installGlobalAdapters(import.meta.url, env, undefined, LASTING);
    expect(installReport.find((entry) => entry.harness === 'antigravity')?.status).toBe(
      'installed',
    );

    const afterInstall = readFileSync(configPath, 'utf8');
    expect(afterInstall).toContain('my-custom-concord');

    const uninstallReport = uninstallGlobalAdapters(env);
    expect(uninstallReport.find((entry) => entry.harness === 'antigravity')?.status).toBe(
      'installed',
    );

    const afterUninstall = readFileSync(configPath, 'utf8');
    expect(afterUninstall).toContain('my-custom-concord');
  });

  it('reports error when Antigravity config file cannot be read', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-antigravity-err-'));
    const configDir = join(home, '.gemini', 'config');
    mkdirSync(configDir, { recursive: true });
    // Making mcp_config.json a directory causes readFileSync to throw EISDIR
    mkdirSync(join(configDir, 'mcp_config.json'));

    const env = { HOME: home, ANTIGRAVITY_AGENT: '1' };
    const report = statusGlobalAdapters(env);
    expect(report.find((entry) => entry.harness === 'antigravity')?.status).toBe('error');
  });

  it('preserves concord server with custom args and env in Antigravity mcp_config.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-antigravity-args-env-'));
    const configDir = join(home, '.gemini', 'config');
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, 'mcp_config.json');
    const customConfig = JSON.stringify({
      mcpServers: {
        concord: {
          command: 'concord-mcp',
          args: ['--custom-port', '8080'],
          env: {
            CUSTOM_ENV: 'active',
          },
        },
      },
    });
    writeFileSync(configPath, customConfig);

    const env = { HOME: home, ANTIGRAVITY_AGENT: '1' };
    const installReport = installGlobalAdapters(import.meta.url, env, undefined, LASTING);
    expect(installReport.find((entry) => entry.harness === 'antigravity')?.status).toBe(
      'installed',
    );

    const afterInstall = readFileSync(configPath, 'utf8');
    expect(afterInstall).toContain('--custom-port');
    expect(afterInstall).toContain('CUSTOM_ENV');

    const uninstallReport = uninstallGlobalAdapters(env);
    expect(uninstallReport.find((entry) => entry.harness === 'antigravity')?.status).toBe(
      'installed',
    );

    const afterUninstall = readFileSync(configPath, 'utf8');
    expect(afterUninstall).toContain('--custom-port');
    expect(afterUninstall).toContain('CUSTOM_ENV');
  });

  it('finishes global uninstall and removes state even when Antigravity hooks are malformed', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-ag-malformed-uninstall-'));
    const env = { HOME: home, USERPROFILE: home };
    const hooksPath = join(home, '.gemini', 'config', 'hooks.json');
    mkdirSync(dirname(hooksPath), { recursive: true });
    const broken = '{ malformed hooks json';
    writeFileSync(hooksPath, broken);

    const statePath = join(home, '.concord', 'adapters.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, '{}');

    const report = uninstallGlobalAdapters(env);
    expect(report).toBeDefined();
    expect(existsSync(statePath)).toBe(false);
    expect(readFileSync(hooksPath, 'utf8')).toBe(broken);
  });

  it.each([
    { problem: 'malformed', detected: false },
    { problem: 'malformed', detected: true },
    { problem: 'unreadable', detected: false },
    { problem: 'unreadable', detected: true },
  ])(
    'uninstalls later adapters when DeepSeek config is $problem (detected: $detected)',
    ({ problem, detected }) => {
      const home = mkdtempSync(join(tmpdir(), 'concord-deepseek-uninstall-'));
      try {
        const bin = join(home, 'bin');
        mkdirSync(bin);
        writeFakeVersion(bin, 'copilot', 'GitHub Copilot CLI 1.0.100.');
        writeFakeVersion(bin, 'devin', 'Devin CLI v3000.3');
        if (detected) writeFakeVersion(bin, 'dsh', '0.2.2');
        const env = { HOME: home, USERPROFILE: home, PATH: bin, ANTIGRAVITY_AGENT: '1' };
        const installed = installGlobalAdapters(import.meta.url, env, undefined, LASTING);
        for (const harness of ['copilot-cli', 'antigravity', 'devin']) {
          expect(installed.find((entry) => entry.harness === harness)?.status).toBe('installed');
        }

        const configPath = join(home, '.dsh', 'cordis.patch.yml');
        mkdirSync(dirname(configPath), { recursive: true });
        rmSync(configPath, { force: true });
        const broken = '- insert: [invalid\n';
        if (problem === 'malformed') writeFileSync(configPath, broken);
        // A directory makes readFileSync fail regardless of the user's permissions.
        else mkdirSync(configPath);
        const statePath = join(home, '.concord', 'adapters.json');
        expect(existsSync(statePath)).toBe(true);

        const report = uninstallGlobalAdapters(env);

        expect(report.find((entry) => entry.harness === 'deepseek')?.status).toBe(
          detected ? 'action_required' : 'not_detected',
        );
        for (const config of [
          join(home, '.copilot', 'mcp-config.json'),
          join(home, '.gemini', 'config', 'mcp_config.json'),
          join(home, '.config', 'devin', 'mcp_config.json'),
        ]) {
          expect(readFileSync(config, 'utf8')).not.toContain('"concord"');
        }
        expect(existsSync(join(home, '.copilot', 'hooks', 'concord.json'))).toBe(false);
        expect(existsSync(join(home, '.gemini', 'config', 'hooks.json'))).toBe(false);
        expect(readFileSync(join(home, '.config', 'devin', 'config.json'), 'utf8')).not.toContain(
          'concord hook',
        );
        expect(existsSync(statePath)).toBe(false);
        if (problem === 'malformed') expect(readFileSync(configPath, 'utf8')).toBe(broken);
        else expect(statSync(configPath).isDirectory()).toBe(true);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('reports action_required with remaining hooks detail when hooks remain but MCP is not registered', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-ag-hooks-remaining-'));
    const env = { HOME: home, USERPROFILE: home, ANTIGRAVITY_AGENT: '1' };
    const hooksPath = join(home, '.gemini', 'config', 'hooks.json');
    mkdirSync(dirname(hooksPath), { recursive: true });
    writeFileSync(
      hooksPath,
      JSON.stringify({
        concord: {
          SessionStart: [{ command: 'concord hook session-start --client antigravity' }],
          PreInvocation: [{ command: 'concord hook pre-invocation --client antigravity' }],
        },
      }),
    );

    const report = statusGlobalAdapters(env);
    const agEntry = report.find((entry) => entry.harness === 'antigravity');
    expect(agEntry?.status).toBe('action_required');
    expect(agEntry?.detail).toContain('Concord lifecycle hooks remain installed');
  });

  it('reports Junie as not_detected when the CLI is absent', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-missing-'));
    const env = { HOME: home, PATH: '' };
    const report = statusGlobalAdapters(env);
    expect(report.find((entry) => entry.harness === 'junie')).toMatchObject({
      detected: false,
      status: 'not_detected',
      capabilities: [],
    });
  });

  it('reports Junie as unsupported_version when below the minimum', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-old-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'junie', '25.10.0');

    const report = statusGlobalAdapters({ HOME: home, PATH: bin });
    expect(report.find((entry) => entry.harness === 'junie')).toMatchObject({
      detected: true,
      status: 'unsupported_version',
      capabilities: [],
    });
  });

  it('installs Junie MCP config and hooks, reporting it as installed', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-current-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'junie', '26.11.1');

    const env = { HOME: home, PATH: bin };
    const report = installGlobalAdapters(import.meta.url, env, undefined, LASTING);

    expect(report.find((entry) => entry.harness === 'junie')).toMatchObject({
      detected: true,
      status: 'installed',
      capabilities: ['pull', 'busy'],
    });
    expect(readFileSync(join(home, '.junie', 'mcp', 'mcp.json'), 'utf8')).toContain('concord-mcp');
    const hooksConfig = readFileSync(join(home, '.junie', 'config.json'), 'utf8');
    expect(hooksConfig).toContain('concord hook junie-session-start');
    expect(hooksConfig).toContain('concord hook junie-user-prompt-submit');
    expect(hooksConfig).toContain('concord hook junie-session-end');
  });

  it('reports Junie as action_required when MCP config is missing', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-no-mcp-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'junie', '26.11.1');

    // Pre-create the config dir without Concord
    const mcpDir = join(home, '.junie', 'mcp');
    mkdirSync(mcpDir, { recursive: true });
    writeFileSync(join(mcpDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }));

    const report = statusGlobalAdapters({ HOME: home, PATH: bin });
    expect(report.find((entry) => entry.harness === 'junie')).toMatchObject({
      detected: true,
      status: 'action_required',
      capabilities: ['pull', 'busy'],
    });
  });

  it('uninstall removes Junie MCP server and hooks', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-uninstall-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeVersion(bin, 'junie', '26.11.1');

    const env = { HOME: home, PATH: bin };
    installGlobalAdapters(import.meta.url, env, undefined, LASTING);

    const uninstallReport = uninstallGlobalAdapters(env);
    const junieEntry = uninstallReport.find((entry) => entry.harness === 'junie');
    expect(junieEntry?.status).toBe('action_required');

    const mcpPath = join(home, '.junie', 'mcp', 'mcp.json');
    if (existsSync(mcpPath)) {
      const remaining = readFileSync(mcpPath, 'utf8');
      expect(remaining).not.toContain('concord-mcp');
    }
    const hooksPath = join(home, '.junie', 'config.json');
    if (existsSync(hooksPath)) {
      const hooksRemaining = readFileSync(hooksPath, 'utf8');
      expect(hooksRemaining).not.toContain('concord hook junie-');
    }
  });

  it('finishes global uninstall and removes state even when Junie hooks config is malformed', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-junie-malformed-uninstall-'));
    const env = { HOME: home, USERPROFILE: home };
    const hooksPath = join(home, '.junie', 'config.json');
    mkdirSync(dirname(hooksPath), { recursive: true });
    const broken = '{ malformed hooks json';
    writeFileSync(hooksPath, broken);

    const statePath = join(home, '.concord', 'adapters.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, '{}');

    const report = uninstallGlobalAdapters(env);
    expect(report).toBeDefined();
    expect(existsSync(statePath)).toBe(false);
    expect(readFileSync(hooksPath, 'utf8')).toBe(broken);
  });
});

describe('versionTuple', () => {
  it('parses a v-prefixed version from Hermes output', () => {
    expect(versionTuple('Hermes Agent v0.22.5')).toEqual([0, 22, 5]);
    expect(versionTuple('v1.2.3')).toEqual([1, 2, 3]);
  });

  it('keeps rejecting version numbers embedded in identifiers', () => {
    expect(versionTuple('HermesAgent0.22.5')).toBeUndefined();
  });
});
