import {
  type FSWatcher,
  existsSync,
  mkdirSync,
  watch,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import { readUserConfig, writeUserConfig } from '../../src/config/user-config.js';
import { createRepositories, openDatabase, openRepositories } from '../../src/db/index.js';
import { registerPullEndpoint, workspaceExists } from '../../src/cli/commands/inbox.js';
import { watchedDirectory } from '../../src/cli/commands/watch.js';
import { openContext } from '../../src/cli/context.js';
import { createServer } from '../../src/server.js';
import { handleSendAgentMessage } from '../../src/tools/agent-messages.js';
import { WorkspaceManager } from '../../src/workspaces/manager.js';
import {
  GENERAL_PROJECT,
  artifactDirName,
  findParentStoreRoot,
  resolveStore,
} from '../../src/workspaces/store.js';

function dir(label: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `concord-${label}-`)));
}

function repoDir(label: string): string {
  const root = dir(label);
  mkdirSync(join(root, '.git'));
  return root;
}

function globalEnv(): { HOME: string } {
  const env = { HOME: dir('home') };
  writeUserConfig(env, { globalMode: true });
  return env;
}

const noRemote = (): undefined => undefined;

const task = {
  taskId: 'TASK-1',
  title: 'Same id in two repositories',
  owner: null,
  agent: null,
  branch: null,
  worktree: null,
  expectedFiles: [],
  modules: [],
  domains: [],
  riskTags: [],
  notes: null,
  parentTaskId: null,
  agentId: null,
} as const;

describe('resolveStore', () => {
  it("keeps today's repository store while global mode is off", () => {
    const root = repoDir('off');
    const store = resolveStore(root, { HOME: dir('home') }, noRemote);
    expect(store).toMatchObject({ kind: 'local', project: '' });
    expect(store.databasePath).toBe(join(root, '.concord', 'concord.db'));
  });

  it('names a repository in the machine-wide store by its git remote', () => {
    const env = globalEnv();
    const store = resolveStore(repoDir('remote'), env, () => 'git@github.com:Org/Repo.git');
    expect(store).toMatchObject({ kind: 'global', project: 'github.com/org/repo' });
    expect(store.databasePath).toBe(join(env.HOME, '.concord', 'global.db'));
    expect(store.concordPath).toMatch(/[/\\]projects[/\\]github.com-org-repo-[0-9a-f]{8}$/u);
  });

  it('names a repository without a remote by its path, and no repository as general', () => {
    const env = globalEnv();
    const root = repoDir('no-remote');
    expect(resolveStore(root, env, noRemote).project).toBe(root);
    expect(resolveStore(dir('scratch'), env, noRemote).project).toBe(GENERAL_PROJECT);
  });

  it('keeps artifact directory names short for deeply nested repositories', () => {
    const deep = `/${'nested-directory/'.repeat(30)}repo`;
    const name = artifactDirName(deep);
    expect(name.length).toBeLessThanOrEqual(73);
    expect(name).toMatch(/directory-repo-[0-9a-f]{8}$/u);
    expect(artifactDirName(`${deep}2`)).not.toBe(name);
  });

  it('keeps a set-up repository in its own store even with global mode on', () => {
    const root = repoDir('set-up');
    openRepositories(join(root, '.concord', 'concord.db')).db.close();
    expect(resolveStore(root, globalEnv(), noRemote).kind).toBe('local');
  });
});

describe('nested repository stores', () => {
  it('refuses to create a nested store when an ancestor store exists', () => {
    const parent = dir('parent-store');
    const nested = join(parent, 'app');
    mkdirSync(join(parent, '.concord'), { recursive: true });
    mkdirSync(join(nested, '.git'), { recursive: true });
    openRepositories(join(parent, '.concord', 'concord.db')).db.close();

    expect(() => openContext(nested, { HOME: dir('home') })).toThrow(
      `Found an existing Concord store at ${parent}, but this checkout resolves to ${nested}`,
    );
    expect(existsSync(join(nested, '.concord'))).toBe(false);
  });

  it('uses an explicitly selected parent store for a nested checkout', () => {
    const parent = dir('explicit-parent-store');
    const nested = join(parent, 'app');
    mkdirSync(join(parent, '.concord'), { recursive: true });
    mkdirSync(join(nested, '.git'), { recursive: true });
    openRepositories(join(parent, '.concord', 'concord.db')).db.close();

    const context = openContext(nested, { HOME: dir('home'), CONCORD_REPO_ROOT: parent });
    try {
      expect(context.repoRoot).toBe(parent);
      expect(context.store.databasePath).toBe(join(parent, '.concord', 'concord.db'));
      expect(existsSync(join(nested, '.concord'))).toBe(false);
      expect(context.repos.checkoutRoot).toBe(parent);
    } finally {
      context.repos.db.close();
    }
  });

  it('allows global-mode workspaces below a local store', () => {
    const parent = dir('global-mode-parent-store');
    const nested = join(parent, 'app');
    const env = globalEnv();
    mkdirSync(join(parent, '.concord'), { recursive: true });
    mkdirSync(join(nested, '.git'), { recursive: true });
    openRepositories(join(parent, '.concord', 'concord.db')).db.close();

    const context = openContext(nested, env);
    try {
      expect(context.store).toMatchObject({
        kind: 'global',
        databasePath: join(env.HOME, '.concord', 'global.db'),
      });
    } finally {
      context.repos.db.close();
    }
    expect(existsSync(join(nested, '.concord'))).toBe(false);
  });

  it('allows setup to initialize a nested repository below an existing store', () => {
    const parent = dir('setup-parent-store');
    const nested = join(parent, 'app');
    mkdirSync(join(parent, '.concord'), { recursive: true });
    mkdirSync(join(nested, '.git'), { recursive: true });
    openRepositories(join(parent, '.concord', 'concord.db')).db.close();

    const context = openContext(nested, { HOME: dir('home') }, { local: true });
    try {
      expect(context.store.databasePath).toBe(join(nested, '.concord', 'concord.db'));
      expect(existsSync(context.store.databasePath)).toBe(true);
    } finally {
      context.repos.db.close();
    }
  });

  it("doesn't let a home-level store capture nested repositories", () => {
    const home = dir('home-boundary');
    const work = join(home, 'work');
    const nested = join(work, 'app');
    mkdirSync(join(home, '.concord'), { recursive: true });
    mkdirSync(join(nested, '.git'), { recursive: true });
    openRepositories(join(home, '.concord', 'concord.db')).db.close();

    expect(findParentStoreRoot(nested, home)).toBeUndefined();
  });

  it('still finds a workspace store between the checkout and home', () => {
    const home = dir('home-with-work-store');
    const work = join(home, 'work');
    const nested = join(work, 'app');
    mkdirSync(join(work, '.concord'), { recursive: true });
    mkdirSync(join(nested, '.git'), { recursive: true });
    openRepositories(join(work, '.concord', 'concord.db')).db.close();

    expect(findParentStoreRoot(nested, home)).toBe(work);
  });

  it('keeps a nested checkout store when both it and a parent store exist', () => {
    const parent = dir('both-stores-parent');
    const nested = join(parent, 'app');
    mkdirSync(join(parent, '.concord'), { recursive: true });
    mkdirSync(join(nested, '.git'), { recursive: true });
    mkdirSync(join(nested, '.concord'), { recursive: true });
    openRepositories(join(parent, '.concord', 'concord.db')).db.close();
    openRepositories(join(nested, '.concord', 'concord.db')).db.close();

    const context = openContext(nested, { HOME: dir('home') });
    try {
      expect(context.repoRoot).toBe(nested);
      expect(context.store.databasePath).toBe(join(nested, '.concord', 'concord.db'));
    } finally {
      context.repos.db.close();
    }
  });
});

describe('messages across projects', () => {
  it('rejects a replay of a prompt from a different project with the same task id', async () => {
    const db = openDatabase(':memory:');
    const first = createRepositories(db, 'github.com/org/a');
    const second = createRepositories(db, 'github.com/org/b');
    registerPullEndpoint(first, 'codex:a', 'codex');
    registerPullEndpoint(first, 'codex:b', 'codex');
    first.tasks.create({ ...task, title: 'Task in A' });
    second.tasks.create({ ...task, title: 'Task in B' });

    const connect = async (repos: ReturnType<typeof createRepositories>) => {
      const server = createServer(repos);
      const client = new Client({ name: 'project-test', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      return { client, server };
    };
    const [a, b] = await Promise.all([connect(first), connect(second)]);
    const prompt = {
      name: 'update_work',
      arguments: {
        operation: 'prompt',
        agent_id: 'codex:a',
        to_agent_id: 'codex:b',
        task_id: 'TASK-1',
        content: 'Please check the result.',
        idempotency_key: 'check-result',
      },
    };

    try {
      const sent = await a.client.callTool(prompt);
      expect(sent.isError).not.toBe(true);

      const replay = await a.client.callTool(prompt);
      expect(replay.structuredContent).toMatchObject({ idempotent_replay: true });
      expect(first.agentMessages.listByTask('TASK-1')).toHaveLength(1);

      const fromSecondProject = await b.client.callTool(prompt);
      expect(fromSecondProject.isError).toBe(true);
      expect(JSON.stringify(fromSecondProject.content)).toContain(
        'idempotency_key was already used for a different message',
      );
      expect(second.agentMessages.listByTask('TASK-1')).toEqual([]);
    } finally {
      for (const { client, server } of [a, b]) {
        await client.close();
        await server.close();
      }
      db.close();
    }
  });

  it("keep a reply on the prompt's task, not the replier's task of the same id", () => {
    const db = openDatabase(':memory:');
    const first = createRepositories(db, 'github.com/org/a');
    const second = createRepositories(db, 'github.com/org/b');
    registerPullEndpoint(first, 'codex:a', 'codex');
    registerPullEndpoint(first, 'codex:b', 'codex');
    first.tasks.create({ ...task, title: 'A' });

    for (const [round, secondHasTask] of [false, true].entries()) {
      if (secondHasTask) second.tasks.create({ ...task, title: 'B' });
      const prompt = handleSendAgentMessage(first, {
        operation: 'prompt',
        agentId: 'codex:a',
        toAgentId: 'codex:b',
        taskId: 'TASK-1',
        content: 'Which schema?',
        idempotencyKey: `prompt-${String(round)}`,
      }).message;
      second.agentMessages.claimPendingForRecipient('codex:b', 'codex');
      const { message: reply, task: replyTask } = handleSendAgentMessage(second, {
        operation: 'reply',
        agentId: 'codex:b',
        replyToMessageId: prompt.messageId,
        content: 'The new one.',
        idempotencyKey: `reply-${String(round)}`,
      });

      expect(reply).toMatchObject({ project: 'github.com/org/a', taskId: 'TASK-1' });
      expect(replyTask?.title).toBe('A');
      expect(first.agentMessages.listByTask('TASK-1')).toContainEqual(reply);
      expect(second.agentMessages.listByTask('TASK-1')).toEqual([]);
    }
  });
});

describe('inbox hooks', () => {
  it('serve a global workspace before its database exists, but not an unset-up repo', () => {
    const root = repoDir('first-session');
    const env = { ...globalEnv(), CONCORD_REPO_ROOT: root };
    expect(existsSync(join(env.HOME, '.concord', 'global.db'))).toBe(false);
    expect(workspaceExists(root, env)).toBe(true);
    expect(workspaceExists(root, { HOME: dir('home'), CONCORD_REPO_ROOT: root })).toBe(false);
  });
});

describe('user config', () => {
  it('reads a missing or malformed file as no choice made', () => {
    const env = { HOME: dir('home') };
    expect(readUserConfig(env)).toEqual({});
    mkdirSync(join(env.HOME, '.concord'), { recursive: true });
    writeFileSync(join(env.HOME, '.concord', 'config.json'), '{not json');
    expect(readUserConfig(env)).toEqual({});
  });

  it('merges a choice into the file, keeping keys it does not know', () => {
    const env = { HOME: dir('home') };
    const path = join(env.HOME, '.concord', 'config.json');
    mkdirSync(join(env.HOME, '.concord'), { recursive: true });
    writeFileSync(path, '{"futureSetting":1}');
    writeUserConfig(env, { globalMode: false });
    expect(readUserConfig(env)).toEqual({ globalMode: false });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ futureSetting: 1, globalMode: false });
  });
});

describe('global mode end to end', () => {
  it('puts two repositories in one store without writing into either', () => {
    const env = globalEnv();
    const first = repoDir('first');
    const second = repoDir('second');
    const manager = WorkspaceManager.fromEnvironment(first, env);

    manager.current().repos.tasks.create(task);
    manager.join(second);
    manager.current().repos.tasks.create({ ...task, title: 'Second repository' });

    expect(
      manager
        .current()
        .repos.tasks.list()
        .map((entry) => entry.title),
    ).toEqual(['Second repository']);
    expect(existsSync(join(first, '.concord'))).toBe(false);
    expect(existsSync(join(second, '.concord'))).toBe(false);

    const cli = openContext(first, { ...env, CONCORD_REPO_ROOT: first });
    expect(cli.store.kind).toBe('global');
    expect(cli.repos.tasks.get('TASK-1')?.title).toBe('Same id in two repositories');
  });

  it('lets concord watch follow database writes before any artifact is written', async () => {
    const root = repoDir('watch');
    const ctx = openContext(root, { ...globalEnv(), CONCORD_REPO_ROOT: root });
    expect(existsSync(ctx.concordPath)).toBe(false);
    let watcher: FSWatcher | undefined;
    const changed = new Promise<true>((resolve) => {
      watcher = watch(watchedDirectory(ctx), () => {
        resolve(true);
      });
    });
    // macOS may report a write to the open WAL file late or never, so keep
    // writing, checkpointing into the database file, until an event arrives.
    const deadline = Date.now() + 4_000;
    let seen = false;
    try {
      for (let n = 1; !seen && Date.now() < deadline; n += 1) {
        ctx.repos.tasks.create({ ...task, taskId: `TASK-${String(n)}` });
        ctx.repos.db.pragma('wal_checkpoint(TRUNCATE)');
        const pause = new Promise<false>((resolve) => setTimeout(resolve, 50, false));
        seen = await Promise.race([changed, pause]);
      }
    } finally {
      watcher?.close();
    }
    expect(seen).toBe(true);
  });

  it('opens the repository store when asked to, as setup does', () => {
    const env = globalEnv();
    const root = repoDir('setup');
    const ctx = openContext(root, { ...env, CONCORD_REPO_ROOT: root }, { local: true });
    expect(ctx.store.kind).toBe('local');
    expect(existsSync(join(root, '.concord', 'concord.db'))).toBe(true);
  });
});
