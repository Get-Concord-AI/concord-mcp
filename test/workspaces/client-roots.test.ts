import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  registerPullEndpoint,
  workspaceStatus,
  workspaceStatusForAgent,
} from '../../src/cli/commands/inbox.js';
import { openContext } from '../../src/cli/context.js';
import { workspaceIdForRoot } from '../../src/config/paths.js';
import { writeUserConfig } from '../../src/config/user-config.js';
import { monitorCapabilityFor } from '../../src/domain/delivery.js';
import { hasExplicitRepoRoot, joinClientRoot } from '../../src/workspaces/client-roots.js';
import { writeFakeCommand } from '../helpers/fake-command.js';
import { registerWorkflowTools } from '../../src/tools/workflow.js';
import {
  type WorkspaceContext,
  WorkspaceManager,
  routedRepositories,
} from '../../src/workspaces/manager.js';

function dir(label: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `concord-${label}-`)));
}

function repoDir(label: string): string {
  const root = dir(label);
  mkdirSync(join(root, '.git'));
  return root;
}

function client(roots: readonly string[] | undefined) {
  return {
    getClientCapabilities: () => (roots === undefined ? {} : { roots: {} }),
    listRoots: () => Promise.resolve({ roots: (roots ?? []).map((uri) => ({ uri })) }),
  };
}

async function deliveryServer(
  duringDelivery: (manager: WorkspaceManager) => void,
  onWrite?: (workspace?: WorkspaceContext) => void,
) {
  const launched = repoDir('launched');
  const manager = WorkspaceManager.fromEnvironment(launched, { HOME: dir('home') });
  const repos = manager.current().repos;

  for (const agentId of ['codex:sender', 'codex:target']) {
    repos.agents.upsert({
      agentId,
      kind: 'codex',
      owner: null,
      model: null,
      pid: null,
      cwd: null,
      worktree: null,
      branch: null,
      summary: null,
      status: 'active',
    });
  }

  repos.agentEndpoints.upsert({
    endpointId: 'e1',
    agentId: 'codex:target',
    provider: 'codex',
    transport: 'local-ipc',
    capabilities: ['local-ipc', 'steer'],
    address: 'ipc',
    credentialHash: 'h',
    status: 'connected',
    expiresAt: null,
  });

  const server = new McpServer({ name: 'test', version: '0' });

  const deliver = () => {
    duringDelivery(manager);
    return Promise.resolve({ provider: 'codex', delivery: 'steer' as const });
  };

  registerWorkflowTools(
    server,
    routedRepositories(manager),
    onWrite,
    (id) => manager.select(id),
    { agentId: 'codex:sender', kind: 'codex', origin: 'session' },
    undefined,
    { deliver },
  );

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'test', version: '0' });

  await Promise.all([mcp.connect(clientSide), server.connect(serverSide)]);

  const prompt = async () => {
    try {
      return await mcp.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          agent_id: 'codex:sender',
          to_agent_id: 'codex:target',
          content: 'hi',
          idempotency_key: 'k1',
        },
      });
    } finally {
      await mcp.close();
    }
  };

  return { launched, manager, repos, prompt };
}

describe('joinClientRoot', () => {
  it("joins the client's first folder when the server started elsewhere", async () => {
    const launched = dir('launched');
    const open = repoDir('open');
    const manager = new WorkspaceManager(launched);

    const joined = await joinClientRoot(
      client(['https://example.com/not-a-folder', pathToFileURL(open).href]),
      manager,
    );

    expect(joined?.repoRoot).toBe(open);
    expect(manager.current().repoRoot).toBe(open);
  });

  it('keeps the working directory for a client without roots', async () => {
    const launched = repoDir('launched');
    const manager = new WorkspaceManager(launched);

    expect(await joinClientRoot(client(undefined), manager)).toBeUndefined();
    expect(manager.current().repoRoot).toBe(launched);
  });

  it('keeps a workspace a tool named while the roots answer was on its way', async () => {
    const launched = repoDir('launched');
    const open = repoDir('open');
    const named = repoDir('named');
    const manager = new WorkspaceManager(launched);

    let answer: (roots: { roots: { uri: string }[] }) => void = () => undefined;

    const slow = {
      getClientCapabilities: () => ({ roots: {} }),
      listRoots: () => new Promise<{ roots: { uri: string }[] }>((resolve) => (answer = resolve)),
    };

    const joining = joinClientRoot(slow, manager);
    manager.select();

    expect(manager.current().repoRoot).toBe(launched);

    answer({ roots: [{ uri: pathToFileURL(open).href }] });
    expect((await joining)?.repoRoot).toBe(open);

    const rejoining = joinClientRoot(slow, manager);
    manager.select(workspaceIdForRoot(named));

    answer({ roots: [{ uri: pathToFileURL(open).href }] });

    expect(await rejoining).toBeUndefined();
    expect(manager.current().repoRoot).toBe(named);
  });

  it('keeps a live delivery in the workspace it started in when the folder joins meanwhile', async () => {
    const open = repoDir('open');

    const { manager, repos, prompt } = await deliveryServer((manager) => {
      manager.join(open);
    });

    const sent = await prompt();

    expect(sent.isError).not.toBe(true);
    expect(manager.current().repoRoot).toBe(open);
    expect(repos.agentMessages.listByAgent('codex:target').map((m) => m.status)).toEqual([
      'delivered',
    ]);
  });

  it('does not second-guess a repository the environment names', () => {
    expect(hasExplicitRepoRoot({ CLAUDE_PROJECT_DIR: '/repo' })).toBe(true);
    expect(hasExplicitRepoRoot({ CONCORD_REPO_ROOT: ' ' })).toBe(false);
  });
});

describe('Cursor session context', () => {
  it('gives the workspace id, and instructions for a repository in the global store', () => {
    const home = dir('home');
    writeUserConfig({ HOME: home }, { globalMode: true });

    const root = repoDir('cursor-global');
    const env = { HOME: home, CONCORD_REPO_ROOT: root };
    const status = workspaceStatus(root, env);

    expect(status).toMatchObject({ workspace_id: workspaceIdForRoot(root), store: 'global' });
    expect(status.instructions).toContain('start_work');

    const fakeConcord = writeFakeCommand(
      home,
      'fake-concord',
      `if (process.argv[3] === 'status') process.stdout.write(${JSON.stringify(JSON.stringify(status))});\n`,
    );

    const hook = join(process.cwd(), 'plugin', 'cursor', 'concord-relay', 'cursor-hook.mjs');

    const result = spawnSync(process.execPath, [hook, 'session-start'], {
      env: { ...process.env, CONCORD_EXECUTABLE: fakeConcord },
      input: JSON.stringify({ conversation_id: 'cursor-global', workspace_roots: [root] }),
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);

    const raw: unknown = JSON.parse(result.stdout);
    const context = z.object({ additional_context: z.string() }).parse(raw).additional_context;

    expect(context).toContain(`workspace_id "${workspaceIdForRoot(root)}"`);
    expect(context).toContain('start_work');
  });

  it('adds no instructions for a set-up repository, which has its own rule file', () => {
    const root = repoDir('cursor-local');

    mkdirSync(join(root, '.concord'));
    writeFileSync(join(root, '.concord', 'concord.db'), '');

    const status = workspaceStatus(root, {
      HOME: dir('home'),
      CONCORD_REPO_ROOT: root,
    });

    expect(status).toEqual({ workspace_id: workspaceIdForRoot(root), store: 'local' });
  });

  it('reports whether the asked agent has an active receiver', async () => {
    const root = repoDir('cursor-receiver');
    mkdirSync(join(root, '.concord'));
    writeFileSync(join(root, '.concord', 'concord.db'), '');
    const env = { HOME: dir('home'), CONCORD_REPO_ROOT: root };
    const agentId = 'cursor:12345678';

    const context = openContext(root, env);
    registerPullEndpoint(
      context.repos,
      agentId,
      'cursor',
      Date.now(),
      monitorCapabilityFor('cursor'),
    );
    const endpoint = context.repos.agentEndpoints.getByAgent(agentId);
    if (endpoint === undefined) throw new Error('expected an endpoint');
    context.repos.db.close();

    expect(await workspaceStatusForAgent(root, env, agentId)).toMatchObject({
      receiver_active: false,
    });

    const heartbeat = openContext(root, env);
    try {
      heartbeat.repos.agentEndpoints.heartbeatReceiver(
        endpoint.endpointId,
        new Date(Date.now() + 60_000).toISOString(),
      );
    } finally {
      heartbeat.repos.db.close();
    }

    expect(await workspaceStatusForAgent(root, env, agentId)).toMatchObject({
      receiver_active: true,
    });
  });
});
