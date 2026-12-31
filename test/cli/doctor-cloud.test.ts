import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { runDoctorCommand } from '../../src/cli/commands/doctor.js';
import {
  buildCloudDoctorReport,
  duplicateAgentKeys,
  findLeftovers,
  moveAsideCommands,
} from '../../src/cli/commands/doctor-cloud.js';
import { agentCachePath } from '../../src/cloud/runtime.js';
import { REQUIRED_CAPABILITIES } from '../../src/cloud/client.js';
import { ensureMachineKey, writeCredentials } from '../../src/cloud/settings.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { fakeCloud, ok } from '../cloud/fake-cloud.js';

const API = 'https://api.concord.test';
/** A literal string inside a regular expression. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const META = {
  apiVersion: 1,
  capabilities: [...REQUIRED_CAPABILITIES],
  mcp: { endpoint: '/mcp', tools: [] },
};

const agent = (agentKey: string) => ({
  id: `${agentKey}-uuid`,
  agentKey,
  kind: 'claude-code',
  summary: null,
  status: 'active',
  lastSeenAt: '2026-10-27T00:00:00.000Z',
});

describe('doctor on a linked machine', () => {
  let home: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'concord-home-'));
    repo = mkdtempSync(join(tmpdir(), 'concord-repo-'));
    mkdirSync(join(repo, '.git'));
    env = { HOME: home, CONCORD_REPO_ROOT: repo };
    writeCredentials(env, { apiUrl: API, apiKey: 'ck_test' });
    ensureMachineKey(env, () => 'machine-1');
  });

  const cloud = (agents = [agent('claude-code:aaaa1111')]) =>
    fakeCloud([
      ['GET /v1/meta', () => ok(META)],
      ['GET /v1/machines', () => ok({ machines: [] })],
      ['GET /v1/agents', () => ok({ agents })],
    ]);

  const report = (fetch = cloud().fetch, platform: NodeJS.Platform = 'darwin') =>
    buildCloudDoctorReport(repo, env, {
      fetch,
      originRemote: () => 'git@github.com:acme/app.git',
      platform,
    });

  it('checks the cloud and never creates a local store', async () => {
    const result = await report();

    expect(result.output).toContain('Machine: linked');
    expect(result.output).toContain('is github.com/acme/app on Concord Cloud');
    expect(result.output).toContain('Key: accepted');
    expect(result.output).toContain('Agent ids: unique');
    expect(result.output).toMatch(/Local state \(unused while this machine is linked\)\n {2}none/u);
    expect(result.healthy).toBe(true);
    expect(existsSync(join(repo, '.concord'))).toBe(false);
    expect(existsSync(join(home, '.concord', 'global.db'))).toBe(false);
  });

  it('reports a present cached session with a live listener and project claim', async () => {
    const present = { ...agent('claude-code:11112222'), lastSeenAt: new Date().toISOString() };
    const stale = agent('claude-code:33334444');
    const remote = { ...agent('claude-code:55556666'), lastSeenAt: present.lastSeenAt };
    for (const entry of [present, stale]) {
      const path = agentCachePath(repo, entry.agentKey);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify({
          apiUrl: API,
          machineKey: 'machine-1',
          machineId: 'machine-id',
          agentId: entry.id,
          watchingUntil: Date.now() + 60000,
        }),
      );
    }
    const { fetch } = fakeCloud([
      ['GET /v1/meta', () => ok(META)],
      ['GET /v1/machines', () => ok({ machines: [] })],
      ['GET /v1/agents', () => ok({ agents: [present, stale, remote] })],
      [
        'GET /v1/tasks',
        () =>
          ok({
            tasks: [
              {
                taskKey: 'TASK-1',
                title: 'Test',
                status: 'active',
                version: 1,
                agentId: present.id,
                assignedAgentId: null,
                updatedAt: present.lastSeenAt,
              },
            ],
          }),
      ],
    ]);
    const output = (await report(fetch)).output;
    expect(output).toContain('claude-code:11112222   registered   TASK-1   wakeable');
    expect(output).not.toContain(stale.agentKey);
    expect(output).not.toContain(remote.agentKey);
  });

  it('reports agent ids that name several agents, which cannot be messaged', async () => {
    const twins = [agent('claude-code:6e68ecad'), agent('claude-code:6e68ecad'), agent('x:1')];
    expect([...duplicateAgentKeys(twins)]).toEqual([['claude-code:6e68ecad', 2]]);

    const result = await report(cloud(twins).fetch);
    expect(result.output).toContain('cannot be delivered: claude-code:6e68ecad (2)');
    expect(result.healthy).toBe(false);
  });

  it('lists leftover local state with its open work, and the commands to move it aside', async () => {
    // A store from before the machine was linked, holding one open task.
    const store = join(repo, '.concord', 'concord.db');
    const repos = createRepositories(openDatabase(store));
    handleClaimWork(repos, { task_id: 'OLD-1', title: 'Old work', owner: 'me', agent: 'a' });
    repos.db.close();
    writeFileSync(`${store}-wal`, '');
    writeFileSync(join(repo, '.concord', 'cloud.json'), '{ "local": true }\n');

    const listed = await report();
    const resolved = realpathSync(store);
    expect(listed.output).toContain(`${resolved}: this repository's local store, 1 open task(s)`);
    expect(listed.output).toContain('a repository link from before Concord 0.17');
    // SQLite's pairing is kept, so a log holding committed work stays with its database.
    expect(listed.output).toMatch(
      new RegExp(
        `mv -n '${escape(resolved)}' '${escape(resolved)}\\.archived-\\d{8}T\\d{6}Z'`,
        'u',
      ),
    );
    expect(listed.output).toMatch(
      new RegExp(
        `mv -n '${escape(resolved)}-wal' '${escape(resolved)}\\.archived-\\d{8}T\\d{6}Z-wal'`,
        'u',
      ),
    );
    // On Windows, the same moves in PowerShell.
    const onWindows = (await report(cloud().fetch, 'win32')).output;
    expect(onWindows).toContain('move them aside (nothing is deleted), in PowerShell:');
    expect(onWindows).toMatch(
      new RegExp(
        `Move-Item -LiteralPath '${escape(resolved)}-wal' -Destination '${escape(resolved)}\\.archived-\\d{8}T\\d{6}Z-wal'`,
        'u',
      ),
    );
    // Leftovers are information, not a failure, and doctor moves nothing itself.
    expect(listed.healthy).toBe(true);
    expect(existsSync(store)).toBe(true);
    expect(readdirSync(join(repo, '.concord')).some((name) => name.includes('archived'))).toBe(
      false,
    );
  });

  it('suggests commands that never overwrite, in the shell of the platform', () => {
    const at = new Date('2026-10-27T16:00:00.000Z');
    const quoted = [
      { path: "/tmp/it's/concord.db", description: '', files: ["/tmp/it's/concord.db"] },
    ];
    expect(moveAsideCommands(quoted, at, 'darwin')).toEqual([
      `mv -n '/tmp/it'\\''s/concord.db' '/tmp/it'\\''s/concord.db.archived-20261027T160000Z'`,
    ]);

    const windows = [
      {
        path: "C:\\Users\\o'neil\\.concord\\global.db",
        description: '',
        files: [
          "C:\\Users\\o'neil\\.concord\\global.db",
          "C:\\Users\\o'neil\\.concord\\global.db-wal",
        ],
      },
    ];
    expect(moveAsideCommands(windows, at, 'win32')).toEqual([
      "Move-Item -LiteralPath 'C:\\Users\\o''neil\\.concord\\global.db' -Destination 'C:\\Users\\o''neil\\.concord\\global.db.archived-20261027T160000Z'",
      "Move-Item -LiteralPath 'C:\\Users\\o''neil\\.concord\\global.db-wal' -Destination 'C:\\Users\\o''neil\\.concord\\global.db.archived-20261027T160000Z-wal'",
    ]);

    // Another run later names another archive.
    expect(moveAsideCommands(quoted, new Date('2026-11-01T09:30:00.000Z'), 'linux')[0]).toContain(
      '.archived-20261101T093000Z',
    );
  });

  it('reports a store it cannot read rather than failing', async () => {
    mkdirSync(join(repo, '.concord'), { recursive: true });
    writeFileSync(join(repo, '.concord', 'concord.db'), 'not a database');
    expect((await findLeftovers(repo, env))[0]?.description).toContain(
      'open tasks not counted (in use, or unreadable by this version)',
    );
  });

  it('lists stores uncounted when the store reader cannot be loaded or throws', async () => {
    mkdirSync(join(repo, '.concord'), { recursive: true });
    writeFileSync(join(repo, '.concord', 'concord.db'), '');
    const notCounted = "this repository's local store, open tasks not counted";

    const unloadable = await findLeftovers(repo, env, () => Promise.resolve(undefined));
    expect(unloadable[0]?.description).toContain(notCounted);

    const throwing = await findLeftovers(repo, env, () =>
      Promise.resolve(() => {
        throw new Error('native module missing');
      }),
    );
    expect(throwing[0]?.description).toContain(notCounted);
  });

  it('loads the store reader only when there is a store to count', async () => {
    let loads = 0;
    const counting = () => {
      loads += 1;
      return Promise.resolve(() => 3);
    };
    expect(await findLeftovers(repo, env, counting)).toEqual([]);
    expect(loads).toBe(0);

    mkdirSync(join(repo, '.concord'), { recursive: true });
    writeFileSync(join(repo, '.concord', 'concord.db'), '');
    expect((await findLeftovers(repo, env, counting))[0]?.description).toBe(
      "this repository's local store, 3 open task(s)",
    );
    expect(loads).toBe(1);
  });

  it('surfaces project MCP config security findings and marks status unhealthy on a linked machine', async () => {
    writeFileSync(
      join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          leaked: {
            command: 'node',
            args: ['server.js'],
            env: {
              OPENAI_API_KEY: 'sk-live-linked-cloud-secret-1234567890',
            },
          },
        },
      }),
    );

    const result = await runDoctorCommand(repo, env, {
      isEphemeral: () => false,
      fetch: cloud().fetch,
    });
    expect(result.healthy).toBe(false);
    expect(result.output).toContain('mcp configs  ACG001 -> .mcp.json:');
  });

  it('is what `concord doctor` runs on a linked machine', async () => {
    const result = await runDoctorCommand(repo, env, {
      isEphemeral: () => false,
      fetch: cloud().fetch,
    });
    expect(result.output).toContain('Concord Cloud');
    expect(result.output).toContain('API: reachable, v1, compatible');
    expect(existsSync(join(repo, '.concord'))).toBe(false);
  });
});

describe('doctor on an unlinked machine', () => {
  it('reports a store it cannot migrate instead of crashing', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'concord-repo-'));
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, '.concord'));
    writeFileSync(join(repo, '.concord', 'concord.db'), 'not a database');
    const env = { HOME: mkdtempSync(join(tmpdir(), 'concord-home-')), CONCORD_REPO_ROOT: repo };

    const result = await runDoctorCommand(repo, env, { isEphemeral: () => false });

    expect(result.output).toContain('store        unreadable:');
    expect(result.healthy).toBe(false);
  });
});
