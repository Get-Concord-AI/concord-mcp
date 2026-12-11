import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from '@commander-js/extra-typings';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { buildStatus, renderStatusText } from '../../src/artifacts/work-state-view.js';
import {
  maybeUpgradeBeforeSetup,
  registerSetupCommand,
  runSetup,
} from '../../src/cli/commands/setup.js';
import { renderTasks } from '../../src/cli/commands/tasks.js';
import { runWho } from '../../src/cli/commands/who.js';
import { openContext } from '../../src/cli/context.js';
import { ensureMachineKey, writeCredentials } from '../../src/cloud/settings.js';
import { cloudTargetFor } from '../../src/cloud/target.js';
import { configureCliWorkspace } from '../../src/cli/workspace-options.js';
import { workspaceIdForRoot } from '../../src/config/paths.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleReviewReady } from '../../src/tools/review-ready.js';
import { canSymlinkFile } from '../helpers/symlink.js';

function repoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'concord-cli-'));
  mkdirSync(join(dir, '.git'));
  return realpathSync(dir);
}

describe('runSetup', () => {
  it('registers one setup command without separate init/install commands', () => {
    const program = new Command();
    registerSetupCommand(program);

    expect(program.commands.map((command) => command.name())).toEqual(['setup']);
  });

  it('on a linked machine, installs instructions but creates no local state', async () => {
    // The 0.16 bug: setup created .concord/concord.db, which then kept the
    // repository local on a linked machine, out of reach of its cloud peers.
    const dir = repoDir();
    const home = mkdtempSync(join(tmpdir(), 'concord-home-'));
    const env = { HOME: home, CODEX_HOME: mkdtempSync(join(tmpdir(), 'concord-codex-')) };
    writeCredentials(env, { apiUrl: 'https://api.concord.test', apiKey: 'ck_test' });
    ensureMachineKey(env, () => 'machine-1');

    const result = await runSetup(dir, { env });

    expect(result.state).toMatchObject({ kind: 'cloud', apiUrl: 'https://api.concord.test' });
    expect(existsSync(join(dir, '.concord'))).toBe(false);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('start_work');
    // And the repository still works through the cloud afterwards.
    expect(cloudTargetFor(dir, env)).toBeDefined();
    expect(() => openContext(dir, env)).toThrow(/works through Concord Cloud/u);
  });

  it('creates state, instructions, and repository-pinned MCP configs', async () => {
    const dir = repoDir();
    const codexHome = mkdtempSync(join(tmpdir(), 'concord-codex-'));
    const result = await runSetup(dir, { env: { CODEX_HOME: codexHome } });

    expect(result.state).toEqual({ kind: 'local', concordPath: join(dir, '.concord') });
    expect(existsSync(join(dir, '.concord', 'concord.db'))).toBe(true);
    expect(existsSync(join(dir, '.concord', 'WORK_STATE.json'))).toBe(true);
    expect(readFileSync(join(dir, '.concord', '.gitignore'), 'utf8')).toContain('\n*\n');
    expect(existsSync(join(dir, '.gitignore'))).toBe(false);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('start_work');
    expect(readFileSync(join(dir, '.cursor', 'mcp.json'), 'utf8')).toContain(
      `"CONCORD_REPO_ROOT": ${JSON.stringify(dir)}`,
    );
  });

  it('lets an explicitly selected nested repository initialize its own store', async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'concord-parent-')));
    const nested = join(parent, 'app');
    const env: NodeJS.ProcessEnv = { CODEX_HOME: mkdtempSync(join(tmpdir(), 'concord-codex-')) };
    mkdirSync(join(parent, '.concord'));
    writeFileSync(join(parent, '.concord', 'concord.db'), 'parent store');
    mkdirSync(join(nested, '.git'), { recursive: true });

    configureCliWorkspace({ repo: 'app' }, parent, env);
    await runSetup(parent, { env, mcp: false });

    expect(env['CONCORD_REPO_ROOT']).toBe(nested);
    expect(existsSync(join(nested, '.concord', 'concord.db'))).toBe(true);
    expect(readFileSync(join(parent, '.concord', 'concord.db'), 'utf8')).toBe('parent store');
  });

  it('leaves the repository gitignore and a customized Concord gitignore untouched', async () => {
    const dir = repoDir();
    const gitignorePath = join(dir, '.gitignore');
    writeFileSync(gitignorePath, 'node_modules/');
    const concordIgnorePath = join(dir, '.concord', '.gitignore');
    mkdirSync(join(dir, '.concord'));
    writeFileSync(concordIgnorePath, '*\n!HANDOFF.md\n');

    await runSetup(dir, { mcp: false });
    await runSetup(dir, { mcp: false });

    expect(readFileSync(gitignorePath, 'utf8')).toBe('node_modules/');
    expect(readFileSync(concordIgnorePath, 'utf8')).toBe('*\n!HANDOFF.md\n');
  });

  it('prepends the catch-all to an existing Concord gitignore that lacks one', async () => {
    const dir = repoDir();
    const concordIgnorePath = join(dir, '.concord', '.gitignore');
    mkdirSync(join(dir, '.concord'));
    writeFileSync(concordIgnorePath, '!HANDOFF.md\n');

    await runSetup(dir, { mcp: false });

    const rules = readFileSync(concordIgnorePath, 'utf8').split('\n');
    expect(rules.indexOf('*')).toBeGreaterThanOrEqual(0);
    expect(rules.indexOf('*')).toBeLessThan(rules.indexOf('!HANDOFF.md'));
  });

  it.skipIf(!canSymlinkFile())(
    'replaces a symlinked Concord gitignore instead of writing through it',
    async () => {
      const dir = repoDir();
      const rootIgnorePath = join(dir, '.gitignore');
      writeFileSync(rootIgnorePath, 'node_modules/\n');
      mkdirSync(join(dir, '.concord'));
      symlinkSync(rootIgnorePath, join(dir, '.concord', '.gitignore'));

      await runSetup(dir, { mcp: false });

      expect(readFileSync(rootIgnorePath, 'utf8')).toBe('node_modules/\n');
      expect(lstatSync(join(dir, '.concord', '.gitignore')).isFile()).toBe(true);
    },
  );

  it('strips a byte-order mark before prepending the catch-all', async () => {
    const dir = repoDir();
    const concordIgnorePath = join(dir, '.concord', '.gitignore');
    mkdirSync(join(dir, '.concord'));
    writeFileSync(concordIgnorePath, '\uFEFF!HANDOFF.md\n');

    await runSetup(dir, { mcp: false });

    const contents = readFileSync(concordIgnorePath, 'utf8');
    expect(contents).not.toContain('\uFEFF');
    expect(contents.split('\n')).toContain('!HANDOFF.md');
  });

  it('keeps the generated workspace untracked in a real git repository', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'concord-git-')));
    execFileSync('git', ['init', '-q'], { cwd: dir });

    await runSetup(dir, { mcp: false });

    const untracked = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(untracked).not.toContain('.concord/');
    expect(existsSync(join(dir, '.gitignore'))).toBe(false);
  });
});

describe('maybeUpgradeBeforeSetup', () => {
  const update = {
    currentVersion: '0.10.1',
    latestVersion: '0.11.0',
    command: 'npm install -g @concord-ai/concord-mcp@latest',
  };

  it('does not check for updates outside an interactive terminal', async () => {
    const resolveUpdate = vi.fn();

    await expect(maybeUpgradeBeforeSetup({ interactive: false, resolveUpdate })).resolves.toBe(
      false,
    );
    expect(resolveUpdate).not.toHaveBeenCalled();
  });

  it('continues setup when no update is available', async () => {
    const installUpdate = vi.fn();

    await expect(
      maybeUpgradeBeforeSetup({
        interactive: true,
        resolveUpdate: () => Promise.resolve(undefined),
        installUpdate,
      }),
    ).resolves.toBe(false);
    expect(installUpdate).not.toHaveBeenCalled();
  });

  it('continues setup when the user declines the update', async () => {
    const installUpdate = vi.fn();

    await expect(
      maybeUpgradeBeforeSetup({
        interactive: true,
        resolveUpdate: () => Promise.resolve(update),
        askToUpgrade: () => Promise.resolve(false),
        installUpdate,
      }),
    ).resolves.toBe(false);
    expect(installUpdate).not.toHaveBeenCalled();
  });

  it('upgrades and asks the user to rerun setup when accepted', async () => {
    const installUpdate = vi.fn(() => Promise.resolve(0));
    const write = vi.fn();

    await expect(
      maybeUpgradeBeforeSetup({
        interactive: true,
        resolveUpdate: () => Promise.resolve(update),
        askToUpgrade: () => Promise.resolve(true),
        installUpdate,
        write,
      }),
    ).resolves.toBe(true);
    expect(installUpdate).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(expect.stringContaining('Rerun concord setup'));
  });

  it('fails instead of running setup after an unsuccessful upgrade', async () => {
    await expect(
      maybeUpgradeBeforeSetup({
        interactive: true,
        resolveUpdate: () => Promise.resolve(update),
        askToUpgrade: () => Promise.resolve(true),
        installUpdate: () => Promise.resolve(1),
      }),
    ).rejects.toThrow('upgrade failed with exit code 1');
  });
});

describe('renderTasks', () => {
  it('shows a placeholder when there are no tasks', () => {
    expect(renderTasks([])).toContain('calling start_work');
  });

  it('renders a row per task', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Retry', agent: 'claude-code' });
    const output = renderTasks(repos.tasks.list());
    expect(output).toContain('TASK-12');
    expect(output).toContain('claude-code');
    expect(output).toContain('Retry');
    expect(output).toContain(repos.tasks.get('TASK-12')?.updatedAt ?? 'missing timestamp');
  });
});

describe('buildStatus / renderStatusText', () => {
  let repos: Repositories;
  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it('reports none across all sections when empty', () => {
    const text = renderStatusText(buildStatus(repos));
    expect(text).toContain('Active work\n  none');
    expect(text).toContain('Potential overlaps\n  none');
  });

  it('lists active work and overlaps between active tasks', () => {
    handleClaimWork(repos, {
      task_id: 'TASK-12',
      title: 'Retry',
      agent: 'claude-code',
      branch: 'feat/retry',
      modules: ['billing'],
    });
    handleClaimWork(repos, {
      task_id: 'TASK-14',
      title: 'Invoices',
      agent: 'codex',
      modules: ['billing'],
    });

    const view = buildStatus(repos);
    expect(view.active).toHaveLength(2);
    expect(view.overlaps).toHaveLength(1);

    const text = renderStatusText(view);
    expect(text).toContain('TASK-12');
    expect(text).toContain(view.active[0]?.updatedAt ?? 'missing timestamp');
    expect(text).toContain('touches: billing');
    expect(text).toContain('TASK-12 <-> TASK-14');
  });

  it('annotates a subtask with its parent in the active list', () => {
    handleClaimWork(repos, {
      task_id: 'FE-1',
      title: 'Frontend',
      modules: ['app-shell'],
      agent: 'codex',
    });
    handleClaimWork(repos, {
      task_id: 'FE-1.1',
      title: 'Sub',
      parent_task_id: 'FE-1',
      modules: ['todo-ui'],
      agent: 'codex',
    });
    const text = renderStatusText(buildStatus(repos));
    expect(text).toContain('(child of FE-1)');
  });

  it('surfaces a later overlap to the earlier claimant on read (closes the point-in-time gap)', () => {
    // The first claim sees no overlaps — nobody else was active yet (#29).
    const first = handleClaimWork(repos, {
      task_id: 'TASK-1',
      title: 'Frontend',
      domains: ['todo'],
    });
    expect(first.overlaps).toEqual([]);
    expect(first.checkedAgainst).toBe(0);

    // A second, overlapping claim lands after. The earlier claimant was never
    // told at claim time — but status recomputes overlaps live, so the pair is
    // now visible to both sides.
    handleClaimWork(repos, { task_id: 'TASK-2', title: 'Backend', domains: ['todo'] });

    const view = buildStatus(repos);
    expect(view.overlaps).toHaveLength(1);
    expect(renderStatusText(view)).toContain('TASK-1 <-> TASK-2');
  });

  it('lists review-ready tasks and their open questions', () => {
    handleClaimWork(repos, { task_id: 'TASK-9', title: 'Retry', modules: ['billing'] });
    handleReviewReady(repos, {
      task_id: 'TASK-9',
      plan_summary: 'x',
      tests_run: ['pnpm test'],
      open_questions: ['Sync or queued retries?'],
    });

    const view = buildStatus(repos);
    expect(view.reviewReady[0]?.openQuestionCount).toBe(1);
    expect(view.active).toHaveLength(0);
    expect(renderStatusText(view)).toContain('Sync or queued retries?');
  });

  it("includes the presence roster and renders a Who's here section", () => {
    handleRegisterAgent(repos, {
      agent_id: 'claude-code:7p8v',
      kind: 'claude-code',
      summary: 'building frontend',
    });
    const view = buildStatus(repos);
    expect(view.presence).toHaveLength(1);
    expect(view.presence[0]?.liveness).toBe('live');

    const text = renderStatusText(view);
    expect(text).toContain("Who's here");
    expect(text).toContain('claude-code:7p8v');
    expect(text).toContain('building frontend');
  });

  it("shows Who's here / none when no agent has registered", () => {
    expect(renderStatusText(buildStatus(repos))).toContain("Who's here\n  none");
  });

  it('flags a stale claim once its owning agent has gone away', () => {
    handleRegisterAgent(repos, { agent_id: 'claude-code:7p8v', kind: 'claude-code' });
    handleClaimWork(repos, {
      task_id: 'TASK-42',
      title: 'Retry',
      modules: ['billing'],
      agent_id: 'claude-code:7p8v',
    });

    // Fresh: nothing stale yet.
    expect(buildStatus(repos).staleClaims).toEqual([]);

    // 31 minutes later the agent is past the away threshold.
    const later = Date.now() + 31 * 60 * 1000;
    const view = buildStatus(repos, later);
    expect(view.staleClaims).toHaveLength(1);
    expect(view.staleClaims[0]?.taskId).toBe('TASK-42');
    expect(view.staleClaims[0]?.agentId).toBe('claude-code:7p8v');
    expect(view.presence).toEqual([]);
    expect(view.communications).toEqual([]);

    const text = renderStatusText(view);
    expect(text).toContain('Stale claims');
    expect(text).toContain('TASK-42');
    expect(text).toContain('claude-code:7p8v');
  });
});

describe('runWho', () => {
  it('lists agents registered in the workspace', async () => {
    const dir = repoDir();
    await runSetup(dir, { mcp: false });
    handleRegisterAgent(openContext(dir).repos, {
      agent_id: 'claude-code:7p8v',
      kind: 'claude-code',
      summary: 'building frontend',
    });
    const out = runWho(dir);
    expect(out).toContain("Who's here");
    expect(out).toContain('claude-code:7p8v');
    expect(out).toContain('building frontend');
  });

  it('pages older agents separately from the present roster', async () => {
    const dir = repoDir();
    await runSetup(dir, { mcp: false });
    const repos = openContext(dir).repos;
    const now = Date.now();
    repos.agents.upsert({ agentId: 'present-agent', kind: 'test' });
    for (let i = 0; i < 5; i++) {
      repos.agents.upsert(
        { agentId: `older-agent-${String(i)}`, kind: 'test' },
        new Date(now - (i + 1) * 3600_000).toISOString(),
      );
    }
    const current = runWho(dir, now);
    expect(current).toContain('present-agent');
    expect(current).toContain('1 present (5 older');
    expect(current).not.toContain('older-agent-');
    const first = runWho(dir, now, { archived: true, limit: 2 });
    expect(first).toContain('older-agent-0');
    expect(first).toContain('older-agent-1');
    expect(first).not.toContain('older-agent-2');
    const cursor = /Next cursor: (.+)/u.exec(first)?.[1];
    expect(cursor).toBeDefined();
    const next = runWho(dir, now, { archived: true, limit: 2, cursor });
    expect(next).toContain('older-agent-2');
    expect(next).toContain('older-agent-3');
    expect(next).not.toContain('older-agent-1');
  });

  it('shows none when nobody has registered', async () => {
    const dir = repoDir();
    await runSetup(dir, { mcp: false });
    expect(runWho(dir)).toContain('none');
  });
});

describe('CLI workspace selection', () => {
  it('uses the same CONCORD_REPO_ROOT override as MCP resolution', () => {
    const selected = repoDir();
    const elsewhere = repoDir();
    const context = openContext(elsewhere, { CONCORD_REPO_ROOT: selected });

    expect(context.repoRoot).toBe(selected);
    expect(context.workspaceId).toBe(workspaceIdForRoot(selected));
  });

  it('configures an explicit --repo from any launch directory', () => {
    const selected = repoDir();
    const elsewhere = repoDir();
    const env: NodeJS.ProcessEnv = {};
    const identity = configureCliWorkspace({ repo: selected }, elsewhere, env);

    expect(identity).toEqual({
      workspaceId: workspaceIdForRoot(selected),
      repoRoot: selected,
    });
    expect(openContext(elsewhere, env).repoRoot).toBe(selected);
  });

  it('keeps an explicitly selected store root inside an outer git repository', () => {
    const outer = repoDir();
    const selected = join(outer, 'workspace');
    mkdirSync(join(selected, '.concord'), { recursive: true });
    openDatabase(join(selected, '.concord', 'concord.db')).close();
    const nested = join(selected, 'app');
    mkdirSync(join(nested, '.git'), { recursive: true });
    const env: NodeJS.ProcessEnv = {};

    const identity = configureCliWorkspace({ repo: selected }, nested, env);
    expect(identity?.repoRoot).toBe(realpathSync(selected));
    expect(env['CONCORD_REPO_ROOT']).toBe(realpathSync(selected));

    const context = openContext(nested, env);
    try {
      expect(context.repoRoot).toBe(realpathSync(selected));
      expect(context.store.databasePath).toBe(join(selected, '.concord', 'concord.db'));
      expect(existsSync(join(nested, '.concord'))).toBe(false);
    } finally {
      context.repos.db.close();
    }
  });

  it('selects the MCP workspace id through --workspace', () => {
    const selected = repoDir();
    const elsewhere = repoDir();
    const env: NodeJS.ProcessEnv = {};
    const workspaceId = workspaceIdForRoot(selected);

    expect(configureCliWorkspace({ workspace: workspaceId }, elsewhere, env)?.repoRoot).toBe(
      selected,
    );
    expect(openContext(elsewhere, env).workspaceId).toBe(workspaceId);
  });

  it('rejects conflicting CLI selectors', () => {
    const selected = repoDir();
    expect(() =>
      configureCliWorkspace(
        { repo: selected, workspace: workspaceIdForRoot(selected) },
        selected,
        {},
      ),
    ).toThrow(/either --repo or --workspace/u);
  });
});
