import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { availablePort } from '../../src/cli/local-port.js';
import { agentIdForSession } from '../../src/domain/identity.js';
import { CodexDaemonClient } from '../../src/relay/codex-client.js';
import type { Conversation, Intent } from '../e2e/real/fake-model/brain.js';
import { FakeModel } from '../e2e/real/fake-model/server.js';

/**
 * Runner for the real #359 host spike. Opt in with CONCORD_359_HOST=1.
 *
 * The store is a git repo created under the run root. Concord is the CLI on
 * PATH, or CONCORD_359_CONCORD_BIN, pointed at that repo with a fresh HOME.
 * The user's CODEX_HOME and the Exo store are not read and not written.
 * The parent runner only assigns. The child thread accepts and finishes
 * through Concord MCP, using the SessionStart identity. The script is local
 * to this FakeModel instance.
 */

const PARENT = 'runner:359-parent';
const TASK = '359-host-inocuo';
const REPORT = '/tmp/359-host-real-report.json';

const HOOK_TRUST = {
  session_start: 'sha256:f1921c86c53414742ff8eeab40334b6b32e7dbd75e6e2ee408633cb2771d0533',
  post_tool_use: 'sha256:7a21a227ed91b2a34bee521d7881d35a3640bb1a33e982574872cabf35e93582',
  stop: 'sha256:4111763c3f2997c80a72c7e05765f181c777672646e7c52bc9ad6b8fed8f0930',
} as const;

const threadSchema = z.object({ thread: z.object({ id: z.string().min(1) }).loose() }).loose();
const turnSchema = z.object({ turn: z.object({ id: z.string().min(1) }).loose() }).loose();
const agentSchema = z.object({
  agent_id: z.string(),
  kind: z.string(),
  cwd: z.string().nullable(),
});
const workSchema = z
  .object({
    version: z.number().int().optional(),
    status: z.string().optional(),
    error: z.string().optional(),
    task: z
      .object({ version: z.number().int(), agentId: z.string().nullable().optional() })
      .loose()
      .optional(),
  })
  .loose();

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface TurnNote {
  role: 'bootstrap' | 'task';
  ok: boolean;
  turnId: string | null;
  detail: string | null;
}

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const step of cleanup.reverse()) {
    try {
      step();
    } catch {
      // The next step still has to run.
    }
  }
  cleanup.length = 0;
});

function run(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): CommandResult {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.error === undefined ? result.stderr : `${result.stderr}${result.error.message}`,
  };
}

function must(result: CommandResult, label: string): string {
  if (result.status !== 0) {
    throw new Error(`${label} exited ${String(result.status)}: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function configuredPath(command: string, envName: string): string {
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const found = spawnSync('which', [command], { encoding: 'utf8' });
  const path = found.stdout.trim();
  if (found.status !== 0 || path === '') {
    throw new Error(`missing ${command}; set ${envName}`);
  }
  return path;
}

function runRoot(): string {
  const fromEnv = process.env['CONCORD_359_RUN_ROOT']?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  return join(homedir(), 'src', 'concord-359-host-run');
}

function forbiddenDb(): string {
  const fromEnv = process.env['CONCORD_359_FORBIDDEN_DB']?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  // setup-home.ts replaces HOME before the test. The password entry stays put.
  return join(userInfo().homedir, 'exo', '.concord', 'concord.db');
}

function foreignRows(dbPath: string, taskId: string, agentIds: readonly string[]): number {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 2000');
    const count = z.object({ n: z.number() });
    const tasks = count.parse(
      db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?').get(taskId),
    );
    let agents = 0;
    const agentCount = db.prepare('SELECT COUNT(*) AS n FROM agents WHERE agent_id = ?');
    for (const agentId of agentIds) {
      agents += count.parse(agentCount.get(agentId)).n;
    }
    return tasks.n + agents;
  } finally {
    db.close();
  }
}

function sandboxEnv(
  home: string,
  repo: string,
  modelBase: string,
  codexBin: string,
  concordBin: string,
): NodeJS.ProcessEnv {
  return {
    HOME: home,
    CODEX_HOME: join(home, '.codex'),
    PATH: [
      dirname(codexBin),
      dirname(concordBin),
      dirname(process.execPath),
      '/usr/bin',
      '/bin',
    ].join(':'),
    LANG: 'C.UTF-8',
    TMPDIR: join(home, '..', 'tmp'),
    CONCORD_REPO_ROOT: repo,
    CONCORD_NO_UPDATE_CHECK: '1',
    CONCORD_TELEMETRY_DISABLED: '1',
    FAKE_MODEL_KEY: 'fake',
    FAKE_MODEL_BASE: modelBase,
  };
}

function writeCodexConfig(home: string, baseUrl: string): void {
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const configPath = join(codexHome, 'config.toml');
  const trust = Object.entries(HOOK_TRUST)
    .map(
      ([event, hash]) => `[hooks.state."${configPath}:${event}:0:0"]\ntrusted_hash = "${hash}"\n`,
    )
    .join('\n');
  writeFileSync(
    configPath,
    [
      'model_provider = "fake"',
      'model = "fake-model"',
      '',
      '[model_providers.fake]',
      'name = "fake"',
      `base_url = "${baseUrl}"`,
      'env_key = "FAKE_MODEL_KEY"',
      'wire_api = "responses"',
      '',
      '[mcp_servers.concord]',
      'command = "concord-mcp"',
      '',
      '[[hooks.SessionStart]]',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      'command = "concord inbox register --from-hook --provider codex"',
      '',
      '[[hooks.PostToolUse]]',
      '[[hooks.PostToolUse.hooks]]',
      'type = "command"',
      'command = "concord inbox drain --from-hook --provider codex --format post-tool-use"',
      '',
      '[[hooks.Stop]]',
      '[[hooks.Stop.hooks]]',
      'type = "command"',
      'command = "concord inbox drain --from-hook --provider codex --format stop"',
      '',
      trust,
    ].join('\n'),
  );
}

function agents(dbPath: string): z.infer<typeof agentSchema>[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 2000');
    return z.array(agentSchema).parse(db.prepare('SELECT agent_id, kind, cwd FROM agents').all());
  } finally {
    db.close();
  }
}

function hookVersionExists(home: string, agentId: string): boolean {
  const name = `${createHash('sha256').update(agentId).digest('hex')}.hook-version`;
  return existsSync(join(home, '.concord', 'diagnostics', name));
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

async function untilReady(url: string, server: ChildProcess): Promise<void> {
  const health = `${url.replace(/^ws:/u, 'http:')}/readyz`;
  const started = Date.now();
  for (;;) {
    if (server.exitCode !== null)
      throw new Error(`codex app-server exited ${String(server.exitCode)}`);
    if (Date.now() - started > 30_000) throw new Error('codex app-server did not open /readyz');
    try {
      if ((await fetch(health)).ok) return;
    } catch {
      // The socket is not up yet.
    }
    await sleep(200);
  }
}

async function waitForCodexAgent(dbPath: string): Promise<z.infer<typeof agentSchema> | undefined> {
  const started = Date.now();
  for (;;) {
    const found = agents(dbPath).find((row) => row.kind === 'codex');
    if (found !== undefined) return found;
    if (Date.now() - started > 12_000) return undefined;
    await sleep(400);
  }
}

function parseWork(stdout: string): z.infer<typeof workSchema> | null {
  try {
    return workSchema.parse(JSON.parse(stdout));
  } catch {
    return null;
  }
}

function work(
  concordBin: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  args: readonly string[],
): { status: number | null; body: z.infer<typeof workSchema> | null; raw: string } {
  const result = run(concordBin, ['work', ...args], env, cwd);
  const raw = `${result.stdout}\n${result.stderr}`.trim();
  return { status: result.status, body: parseWork(result.stdout), raw };
}

const taskRowSchema = z.object({
  status: z.string(),
  version: z.number(),
  agent_id: z.string().nullable(),
  assigned_agent_id: z.string().nullable(),
});

function taskRow(dbPath: string, taskId: string): z.infer<typeof taskRowSchema> | null {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 2000');
    const row = db
      .prepare('SELECT status, version, agent_id, assigned_agent_id FROM tasks WHERE task_id = ?')
      .get(taskId);
    if (row === undefined) return null;
    return taskRowSchema.parse(row);
  } finally {
    db.close();
  }
}

function ownershipActors(dbPath: string, taskId: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 2000');
    const rows = z
      .array(z.object({ transition: z.string(), actor_agent_id: z.string() }))
      .parse(
        db
          .prepare(
            'SELECT transition, actor_agent_id FROM task_ownership_events WHERE task_id = ? ORDER BY id',
          )
          .all(taskId),
      );
    return rows.map((row) => `${row.transition}:${row.actor_agent_id}`);
  } finally {
    db.close();
  }
}

/** Script for this spike only. It never calls start_work and never uses --agent. */
function scenarioIntent(conversation: Conversation): Intent {
  const called = (suffix: string): boolean =>
    conversation.calls.some((call) => call.name.endsWith(suffix));
  const last = (pattern: RegExp): string | undefined =>
    [...conversation.prompt.matchAll(pattern)].at(-1)?.[1];
  // Codex resends earlier user prompts. The live instruction is the last one.
  const task = last(/task=(\S+)/gu);
  const version = last(/expected_version=(\d+)/gu);
  const agentId = last(/agent=(\S+)/gu);
  if (task === undefined || version === undefined || agentId === undefined) {
    return { kind: 'text', text: 'Done.' };
  }
  const identity = { agent_id: agentId };
  if (conversation.prompt.includes('359-ACCEPT') && !called('transfer_work')) {
    return {
      kind: 'concord',
      operation: 'transfer_work',
      input: {
        ...identity,
        task_id: task,
        action: 'accept',
        expected_version: Number(version),
      },
    };
  }
  if (conversation.prompt.includes('359-FINISH') && !called('finish_work')) {
    return {
      kind: 'concord',
      operation: 'finish_work',
      input: {
        ...identity,
        task_id: task,
        expected_version: Number(version),
        outcome: 'review_ready',
        what_changed: 'nota inocua del corte 359',
      },
    };
  }
  return { kind: 'text', text: 'Done.' };
}

/**
 * `danger-full-access` is only allowed inside a network namespace whose only
 * interface is loopback, with the run home under `/tmp` and the Exo database
 * not mounted. Anywhere else the test stops before starting the thread.
 */
function offlineTemporaryNamespace(
  home: string,
  protectedDb: string,
): { ok: true; interfaces: string[] } | { ok: false; detail: string } {
  let raw: string;
  try {
    raw = readFileSync('/proc/net/dev', 'utf8');
  } catch {
    return { ok: false, detail: 'missing /proc/net/dev' };
  }
  const interfaces = raw
    .split('\n')
    .slice(2)
    .map((line) => line.trim().split(':')[0] ?? '')
    .filter((name) => name !== '');
  let route: string;
  try {
    route = readFileSync('/proc/net/route', 'utf8');
  } catch {
    return { ok: false, detail: 'missing /proc/net/route' };
  }
  const defaultRoute = route
    .split('\n')
    .slice(1)
    .some((line) => line.split('\t')[1] === '00000000');
  const loopback = interfaces.length === 1 && interfaces[0] === 'lo' && !defaultRoute;
  const temporary = resolve(home).startsWith('/tmp/') && !existsSync(protectedDb);
  if (loopback && temporary) return { ok: true, interfaces };
  return {
    ok: false,
    detail: `interfaces=${interfaces.join(',') || 'none'} defaultRoute=${String(defaultRoute)} home=${resolve(home)} exoDbVisible=${String(existsSync(protectedDb))}`,
  };
}

function versionOf(body: z.infer<typeof workSchema> | null): number | undefined {
  if (body === null) return undefined;
  if (body.version !== undefined) return body.version;
  return body.task?.version;
}

describe.skipIf(process.env['CONCORD_359_HOST'] !== '1')('real Codex host spike', () => {
  it('accepts and finishes from the hook-attested Codex thread', async () => {
    const codexBin = configuredPath('codex', 'CONCORD_359_CODEX_BIN');
    const concordBin = configuredPath('concord', 'CONCORD_359_CONCORD_BIN');
    const base = runRoot();
    const protectedDb = forbiddenDb();
    expect(existsSync(codexBin)).toBe(true);
    expect(existsSync(concordBin)).toBe(true);
    mkdirSync(base, { recursive: true });
    const version = run(codexBin, ['--version'], { PATH: '/usr/bin:/bin', HOME: base }, base);
    expect(version.stdout).toContain('0.180.0');

    const exoBefore = existsSync(protectedDb) ? statSync(protectedDb).mtimeMs : null;
    const root = join(base, `run-${String(process.pid)}`);
    rmSync(root, { recursive: true, force: true });
    const home = join(root, 'home');
    // The repo sits inside HOME. The CLI stops its parent-store walk at
    // os.homedir(), so a sibling checkout would see a store above this sandbox.
    const repo = join(home, 'repo');
    const child = join(home, 'child');
    const tmp = join(root, 'tmp');
    for (const directory of [home, repo, tmp]) mkdirSync(directory, { recursive: true });
    cleanup.push(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const git = (cwd: string, args: readonly string[]): string =>
      must(
        run('git', args, { PATH: '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1' }, cwd),
        args.join(' '),
      );
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Concord 359']);
    git(repo, ['config', 'user.email', 'e2e@concord.invalid']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['worktree', 'add', '--detach', child, 'HEAD']);
    expect(run('git', ['remote'], { PATH: '/usr/bin:/bin' }, repo).stdout.trim()).toBe('');
    expect(run('git', ['remote'], { PATH: '/usr/bin:/bin' }, child).stdout.trim()).toBe('');

    const model = await FakeModel.start();
    model.useDecider(scenarioIntent);
    cleanup.push(() => {
      void model.close();
    });
    writeCodexConfig(home, model.baseUrl);
    const env = sandboxEnv(home, repo, model.baseUrl, codexBin, concordBin);
    const status = must(run(concordBin, ['status'], env, repo), 'concord status');
    const dbPath = join(repo, '.concord', 'concord.db');
    expect(resolve(repo).startsWith(join(userInfo().homedir, 'exo'))).toBe(false);
    expect(existsSync(dbPath)).toBe(true);
    expect(status.toLowerCase()).not.toContain('concord cloud');
    expect(agents(dbPath)).toEqual([]);

    const seatbelt = offlineTemporaryNamespace(home, protectedDb);
    if (!seatbelt.ok) {
      throw new Error(`refusing danger-full-access: ${seatbelt.detail}`);
    }

    const url = `ws://127.0.0.1:${String(await availablePort())}`;
    const logs: string[] = [];
    const server = spawn(codexBin, ['app-server', '--listen', url], {
      cwd: repo,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cleanup.push(() => {
      const pid = server.pid;
      try {
        server.kill('SIGTERM');
      } catch {
        // Already exited.
      }
      if (pid === undefined) return;
      spawnSync('sleep', ['0.3']);
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Exited between the check and the signal.
      }
    });
    server.stdout.on('data', (chunk: Buffer) => {
      if (logs.length < 40) logs.push(chunk.toString('utf8').slice(0, 400));
    });
    server.stderr.on('data', (chunk: Buffer) => {
      if (logs.length < 40) logs.push(chunk.toString('utf8').slice(0, 400));
    });
    await untilReady(url, server);

    const client = new CodexDaemonClient(codexBin, [], url, 20_000);
    cleanup.push(() => {
      client.close();
    });
    await client.connect();
    const started = await client.request(
      'thread/start',
      {
        cwd: child,
        model: 'fake-model',
        // The Concord DB sits outside the child worktree. The check above
        // already refused this seatbelt unless the namespace is loopback-only
        // and the profile is a temporary /tmp home.
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
      },
      60_000,
    );
    const threadId = threadSchema.parse(started).thread.id;
    expect(agents(dbPath).some((row) => row.kind === 'codex')).toBe(false);

    let codexAgent = await waitForCodexAgent(dbPath);
    const turns: TurnNote[] = [];
    if (codexAgent === undefined) {
      const bootstrap = await sendTurn(client, threadId, 'SILENT-bootstrap');
      turns.push({ role: 'bootstrap', ...bootstrap });
      if (bootstrap.ok) codexAgent = await waitForCodexAgent(dbPath);
    }

    const boundId = agentIdForSession('codex', threadId);
    const attested =
      codexAgent !== undefined &&
      hookVersionExists(home, codexAgent.agent_id) &&
      codexAgent.agent_id === boundId;
    let assigned = false;
    let taskVersion: number | null = null;
    const bootstrapFailed = turns.some((turn) => turn.role === 'bootstrap' && !turn.ok);
    if (attested && !bootstrapFailed) {
      const startedWork = work(concordBin, env, repo, [
        'start',
        '--agent',
        PARENT,
        '--kind',
        'runner',
        '--task',
        TASK,
        '--title',
        'nota local',
      ]);
      taskVersion = versionOf(startedWork.body) ?? null;
      if (startedWork.status === 0 && taskVersion !== null) {
        const assignedWork = work(concordBin, env, repo, [
          'transfer',
          '--agent',
          PARENT,
          '--kind',
          'runner',
          '--task',
          TASK,
          '--action',
          'assign',
          '--to',
          boundId,
          '--expected-version',
          String(taskVersion),
        ]);
        assigned = assignedWork.status === 0;
        taskVersion = versionOf(assignedWork.body) ?? taskVersion;
      }
    }

    let accept = assigned ? 'pending' : 'skipped';
    let finish = 'pending';
    let acceptRow: z.infer<typeof taskRowSchema> | null = null;
    let finishRow: z.infer<typeof taskRowSchema> | null = null;
    if (assigned && taskVersion !== null && codexAgent !== undefined) {
      const accepted = await sendTurn(
        client,
        threadId,
        `359-ACCEPT task=${TASK} expected_version=${String(taskVersion)} agent=${boundId}`,
      );
      turns.push({ role: 'task', ...accepted });
      acceptRow = taskRow(dbPath, TASK);
      const ownerIsChild =
        acceptRow?.agent_id === boundId &&
        acceptRow.status === 'active' &&
        acceptRow.version === taskVersion + 1;
      accept = accepted.ok && ownerIsChild ? 'accepted' : 'blocked-accept';
      if (accept === 'accepted' && acceptRow !== null) {
        const finished = await sendTurn(
          client,
          threadId,
          `359-FINISH task=${TASK} expected_version=${String(acceptRow.version)} agent=${boundId}`,
        );
        turns.push({ role: 'task', ...finished });
        finishRow = taskRow(dbPath, TASK);
        finish =
          finished.ok && finishRow?.status === 'review_ready' ? 'review_ready' : 'blocked-finish';
      }
    }

    const spike = bootstrapFailed
      ? 'blocked-bootstrap'
      : !attested
        ? 'blocked-registration'
        : !assigned
          ? 'blocked-assign'
          : accept !== 'accepted'
            ? accept
            : finish === 'review_ready'
              ? 'finished'
              : finish;
    const exoAfter = existsSync(protectedDb) ? statSync(protectedDb).mtimeMs : null;
    const serverPid = server.pid;
    const report = {
      codexBin,
      concordBin,
      codexVersion: version.stdout.trim(),
      root,
      repo,
      child,
      dbPath,
      concordStatus: status.trim(),
      spike,
      threadId,
      boundId,
      codexAgent: codexAgent ?? null,
      attested,
      hookVersion: codexAgent === undefined ? false : hookVersionExists(home, codexAgent.agent_id),
      turns,
      assigned,
      accept,
      finish,
      acceptRow,
      finishRow,
      actors: ownershipActors(dbPath, TASK),
      taskVersion,
      modelTurns: model.turns.length,
      modelSteps: model.turns.map((turn) =>
        turn.step.kind === 'tool'
          ? { name: turn.step.name, input: turn.step.input }
          : turn.step.text,
      ),
      logSample: logs.map(redact).filter((line) => line !== ''),
      exoDbVisible: exoBefore !== null,
      exoDbUntouched: exoBefore === exoAfter,
    };
    writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);

    try {
      server.kill('SIGTERM');
    } catch {
      // Already exited.
    }
    if (serverPid !== undefined) {
      spawnSync('sleep', ['0.4']);
      let alive = true;
      try {
        process.kill(serverPid, 0);
      } catch {
        alive = false;
      }
      if (alive) {
        try {
          process.kill(serverPid, 'SIGKILL');
        } catch {
          // Exited between the check and the signal.
        }
      }
    }
    rmSync(root, { recursive: true, force: true });

    if (existsSync(protectedDb)) {
      expect(foreignRows(protectedDb, TASK, [boundId, PARENT])).toBe(0);
    }
    expect(report.exoDbUntouched).toBe(true);
    expect(existsSync(root)).toBe(false);
    expect(report.dbPath.startsWith(root)).toBe(true);
    expect(report.accept).toBe('accepted');
    expect(report.finish).toBe('review_ready');
    expect(report.acceptRow?.agent_id).toBe(boundId);
    expect(report.spike).toBe('finished');
  }, 240_000);
});

async function sendTurn(
  client: CodexDaemonClient,
  threadId: string,
  text: string,
): Promise<{ ok: boolean; turnId: string | null; detail: string | null }> {
  try {
    const completed = new Map<string, string>();
    client.onNotification((notification) => {
      if (notification.method !== 'turn/completed') return;
      completed.set(notification.turn.id, notification.turn.status ?? 'completed');
    });
    const result = await client.request(
      'turn/start',
      {
        threadId,
        effort: 'low',
        input: [{ type: 'text', text }],
      },
      90_000,
    );
    const parsed = turnSchema.safeParse(result);
    if (!parsed.success) {
      return { ok: false, turnId: null, detail: 'turn/start lacked turn.id' };
    }
    const startedId = parsed.data.turn.id;
    const started = Date.now();
    let status = completed.get(startedId);
    while (status === undefined) {
      if (Date.now() - started > 90_000) {
        status = 'timeout';
        break;
      }
      await sleep(100);
      status = completed.get(startedId);
    }
    const failed = status === 'timeout' || status === 'failed';
    return {
      ok: !failed,
      turnId: startedId,
      detail: failed ? status : null,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'turn/start failed';
    return { ok: false, turnId: null, detail };
  }
}

function redact(text: string): string {
  if (/authorization|api[_-]?key|secret|token|bearer|BEGIN /iu.test(text)) return '[redacted]';
  return text.replaceAll(/\s+/gu, ' ').trim().slice(0, 240);
}
