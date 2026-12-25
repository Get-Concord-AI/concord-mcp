import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  cloudSessionFor,
  connectCloud,
  createCloudProxyServer,
  forwardedArguments,
  type CloudSession,
} from '../../src/cloud/proxy.js';
import type { ReservationKeeper } from '../../src/cloud/reservations.js';
import { ensureMachineKey, writeCredentials } from '../../src/cloud/settings.js';
import { machineProjectKey } from '../../src/cloud/target.js';
import { leaveNotice } from '../../src/config/session-activity.js';
import { writeUserConfig } from '../../src/config/user-config.js';
import { workspaceIdForRoot } from '../../src/config/paths.js';
import {
  agentIdForSession,
  parseOpenCodeRequestIdentityMetadata,
  resolveOpenCodeRequestIdentity,
} from '../../src/domain/identity.js';

const SESSION_AGENT = { agentId: 'claude-code:aaaa1111', kind: 'claude-code', origin: 'session' };

describe('forwardedArguments', () => {
  const session = {
    identity: { ...SESSION_AGENT, origin: 'session' as const },
    repoRoot: '/repo',
    checkoutRoot: '/repo',
  };

  it('acts as the session on write tools, whatever agent the model names', () => {
    expect(forwardedArguments('update_work', { agent_id: 'claude-code:peer' }, session)).toEqual({
      agent_id: SESSION_AGENT.agentId,
    });
    expect(forwardedArguments('start_work', { kind: 'codex' }, session)).toEqual({
      agent_id: SESSION_AGENT.agentId,
      kind: 'claude-code',
    });
  });

  it('keeps an operator-chosen identity when request metadata identifies OpenCode', () => {
    const operatorSession = {
      ...session,
      identity: { agentId: 'alpha', kind: 'codex', origin: 'operator' as const },
      requestIdentity: resolveOpenCodeRequestIdentity,
    };

    expect(
      forwardedArguments(
        'update_work',
        { agent_id: 'opencode:request-session' },
        operatorSession,
        parseOpenCodeRequestIdentityMetadata({
          'ai.opencode/sessionID': 'ses_private_opencode_session_3',
        }),
      ),
    ).toEqual({ agent_id: 'alpha' });
  });

  it('leaves the agent a read names alone, and every call without a session', () => {
    expect(forwardedArguments('inspect_work', { agent_id: 'claude-code:peer' }, session)).toEqual({
      agent_id: 'claude-code:peer',
    });
    expect(
      forwardedArguments(
        'update_work',
        { agent_id: 'codex:1' },
        { ...session, identity: undefined },
      ),
    ).toEqual({ agent_id: 'codex:1' });
  });

  it('makes paths in a linked worktree relative to that worktree', () => {
    const worktree = { ...session, checkoutRoot: '/worktrees/task' };
    const args = { expected_files: ['/worktrees/task/src/a.ts', '/repo/src/b.ts'] };
    expect(forwardedArguments('inspect_work', args, worktree)).toEqual({
      expected_files: ['src/a.ts', 'src/b.ts'],
    });
  });

  it('treats a name that merely starts with two dots as inside', () => {
    const args = { expected_files: ['/repo/..config/a.ts', '/repo/../elsewhere/b.ts'] };
    expect(forwardedArguments('inspect_work', args, session)).toEqual({
      expected_files: ['..config/a.ts', '/repo/../elsewhere/b.ts'],
    });
  });

  it('sends file paths relative to the repository', () => {
    const args = { expected_files: ['/repo/src/a.ts', 'src/b.ts', '/elsewhere/c.ts', '/repo'] };
    expect(forwardedArguments('inspect_work', args, session)).toEqual({
      expected_files: ['src/a.ts', 'src/b.ts', '/elsewhere/c.ts', '/repo'],
    });
  });
});

const rpcRequest = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.object({ protocolVersion: z.string(), arguments: z.json() }).partial().optional(),
});

/**
 * A stand-in for Concord Cloud's `/mcp`: stateless JSON-RPC over HTTP with JSON
 * responses, as the cloud serves it, recording what it receives.
 */
function fakeCloud(): {
  server: Server;
  requests: IncomingHttpHeaders[];
  calls: z.infer<ReturnType<typeof z.json>>[];
} {
  const requests: IncomingHttpHeaders[] = [];
  const calls: z.infer<ReturnType<typeof z.json>>[] = [];
  const server = createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    requests.push(request.headers);
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    request.on('end', () => {
      const message = rpcRequest.parse(JSON.parse(body));
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'fake-cloud', version: '0.0.0' },
            }
          : message.method === 'tools/list'
            ? { tools: [{ name: 'start_work', inputSchema: { type: 'object' } }] }
            : (calls.push(message.params?.arguments ?? null),
              { content: [{ type: 'text', text: 'started' }] });
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  return { server, requests, calls };
}

const temporaryDirectories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterAll(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A linked worktree of `primary` laid out the way git lays it out: `.git` is
 * a pointer file into the primary's gitdir, whose `commondir` leads back to
 * `primary/.git` — the metadata `findRepoRoot` follows to the primary root.
 */
function linkedWorktreeOf(primary: string): string {
  const worktree = temporaryDirectory('concord-linked-');
  const gitDir = join(primary, '.git', 'worktrees', 'linked');
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, 'commondir'), '../..\n');
  writeFileSync(join(gitDir, 'gitdir'), `${join(worktree, '.git')}\n`);
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
  return worktree;
}

describe('the cloud proxy', () => {
  const cloud = fakeCloud();
  let session: CloudSession;
  let client: Client;

  beforeAll(async () => {
    await new Promise<void>((resolve) => cloud.server.listen(0, '127.0.0.1', resolve));
    const { port } = z
      .object({ port: z.number() })
      .parse(cloud.server.address() satisfies AddressInfo | string | null);
    session = {
      apiUrl: `http://127.0.0.1:${String(port)}`,
      bearer: () => Promise.resolve('cak_test'),
      machineKey: 'machine-1',
      projectKey: 'github.com/acme/app',
      repoRoot: '/repo',
      checkoutRoot: '/repo',
      identity: { agentId: SESSION_AGENT.agentId, kind: 'claude-code', origin: 'session' },
    };
    const proxy = createCloudProxyServer(session, () => connectCloud(session));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await proxy.connect(serverSide);
    client = new Client({ name: 'harness', version: '0.0.0' });
    await client.connect(clientSide);
  });

  afterAll(async () => {
    await client.close();
    cloud.server.closeAllConnections();
    await new Promise((resolve) => cloud.server.close(resolve));
  });

  it("lists the cloud's tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['start_work']);
  });

  it('forwards a call as this repository, machine and session', async () => {
    const result = await client.callTool({
      name: 'start_work',
      arguments: { agent_id: 'claude-code:peer', expected_files: ['/repo/src/a.ts'] },
    });
    expect(result.isError).toBeFalsy();
    expect(cloud.calls.at(-1)).toEqual({
      agent_id: SESSION_AGENT.agentId,
      kind: 'claude-code',
      expected_files: ['src/a.ts'],
    });
    expect(cloud.requests.at(-1)).toMatchObject({
      authorization: 'Bearer cak_test',
      'x-concord-project': 'github.com/acme/app',
      'x-concord-machine': 'machine-1',
    });
  });

  it('reports each write to the reservation keeper, shows its notice, and closes it last', async () => {
    const events: string[] = [];
    const keeper: ReservationKeeper = {
      called: (agent, tool) => events.push(`${agent.agentId} ${agent.kind} ${tool}`),
      look: () => Promise.resolve(),
      close: () => {
        events.push('closed');
        return Promise.resolve();
      },
    };
    // Codex's session is known only by the agent_id its model passes.
    const unnamed = { ...session, identity: undefined };
    const proxy = createCloudProxyServer(
      unnamed,
      () => connectCloud(unnamed),
      process.env,
      undefined,
      keeper,
    );
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await proxy.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);
    leaveNotice('codex:cccc3333', 'src/a.ts was taken');

    const read = await harness.callTool({
      name: 'inspect_work',
      arguments: { agent_id: 'codex:cccc3333' },
    });
    expect(JSON.stringify(read.content)).not.toContain('was taken');
    const written = await harness.callTool({
      name: 'start_work',
      arguments: { agent_id: 'codex:cccc3333' },
    });
    expect(written.content).toEqual([
      { type: 'text', text: 'started' },
      { type: 'text', text: 'src/a.ts was taken' },
    ]);

    await proxy.close();
    expect(events).toEqual(['codex:cccc3333 codex start_work', 'closed']);
  });

  it('forwards request-scoped OpenCode identity without persisting its raw session ID', async () => {
    const sessionId = 'ses_private_cloud_opencode';
    const openCodeSession: CloudSession = {
      ...session,
      identity: undefined,
      requestIdentity: resolveOpenCodeRequestIdentity,
    };
    const proxy = createCloudProxyServer(openCodeSession, () => connectCloud(openCodeSession));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await proxy.connect(serverSide);
    const harness = new Client({ name: 'opencode-harness', version: '2.2.3' });
    await harness.connect(clientSide);

    try {
      const result = await harness.callTool({
        name: 'start_work',
        arguments: { agent_id: 'model-selected-peer', kind: 'wrong-kind' },
        _meta: { 'ai.opencode/sessionID': sessionId },
      });

      expect(result.isError).toBeFalsy();
      expect(cloud.calls.at(-1)).toEqual({
        agent_id: agentIdForSession('opencode', sessionId),
        kind: 'opencode',
      });
      expect(JSON.stringify(cloud.calls.at(-1))).not.toContain(sessionId);
    } finally {
      await harness.close();
      await proxy.close();
    }
  });

  it('routes a call to the project its workspace_id names', async () => {
    const other = temporaryDirectory('concord-other-repo-');
    mkdirSync(join(other, '.git'));
    const routed = createCloudProxyServer(session, (target) => connectCloud(target));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await routed.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    try {
      const result = await harness.callTool({
        name: 'inspect_work',
        arguments: {
          workspace_id: workspaceIdForRoot(other),
          expected_files: [join(realpathSync(other), 'src', 'a.ts')],
        },
      });
      expect(result.isError).toBeFalsy();
      expect(cloud.requests.at(-1)).toMatchObject({
        'x-concord-project': machineProjectKey('machine-1', realpathSync(other)),
      });
      // Paths are made relative to the routed workspace, not the server's root.
      expect(cloud.calls.at(-1)).toMatchObject({ expected_files: ['src/a.ts'] });

      // A call without workspace_id stays with the project the server started for.
      await harness.callTool({ name: 'inspect_work', arguments: {} });
      expect(cloud.requests.at(-1)).toMatchObject({
        'x-concord-project': 'github.com/acme/app',
      });
    } finally {
      await harness.close();
      await routed.close();
    }
  });

  it('keeps the session worktree root when workspace_id names its repository', async () => {
    const primary = temporaryDirectory('concord-primary-');
    mkdirSync(join(primary, '.git'));
    const worktree = linkedWorktreeOf(primary);
    const canonicalPrimary = realpathSync(primary);
    const worktreeSession: CloudSession = {
      ...session,
      repoRoot: canonicalPrimary,
      checkoutRoot: worktree,
    };
    const routed = createCloudProxyServer(worktreeSession, (target) => connectCloud(target), {
      CONCORD_ALLOWED_ROOTS: primary,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await routed.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    try {
      const result = await harness.callTool({
        name: 'inspect_work',
        arguments: {
          workspace_id: workspaceIdForRoot(primary),
          expected_files: [join(worktree, 'src', 'b.ts')],
        },
      });
      expect(result.isError).toBeFalsy();
      // The primary checkout names the project the call lands in.
      expect(cloud.requests.at(-1)).toMatchObject({
        'x-concord-project': machineProjectKey('machine-1', canonicalPrimary),
      });
      // ...while paths still relativize against the session's worktree.
      expect(cloud.calls.at(-1)).toMatchObject({ expected_files: ['src/b.ts'] });

      // The same allowlist the local workspace manager enforces applies here:
      // a workspace outside CONCORD_ALLOWED_ROOTS is denied, not rerouted.
      const other = temporaryDirectory('concord-other-');
      mkdirSync(join(other, '.git'));
      const blocked = await harness.callTool({
        name: 'inspect_work',
        arguments: { workspace_id: workspaceIdForRoot(other) },
      });
      expect(blocked.isError).toBe(true);
      expect(JSON.stringify(blocked.content)).toContain('not allowed');
    } finally {
      await harness.close();
      await routed.close();
    }
  });

  it('routes paths inside a linked worktree the workspace_id names', async () => {
    const primary = temporaryDirectory('concord-primary-');
    mkdirSync(join(primary, '.git'));
    const worktree = linkedWorktreeOf(primary);
    const canonicalPrimary = realpathSync(primary);
    const canonicalWorktree = realpathSync(worktree);
    // The server started at the primary checkout; the hook named the worktree.
    const routed = createCloudProxyServer(session, (target) => connectCloud(target), {
      CONCORD_ALLOWED_ROOTS: primary,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await routed.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    try {
      const result = await harness.callTool({
        name: 'inspect_work',
        arguments: {
          workspace_id: workspaceIdForRoot(worktree),
          expected_files: [join(canonicalWorktree, 'src', 'c.ts')],
        },
      });
      expect(result.isError).toBeFalsy();
      // The worktree's primary checkout names the project...
      expect(cloud.requests.at(-1)).toMatchObject({
        'x-concord-project': machineProjectKey('machine-1', canonicalPrimary),
      });
      // ...while the worktree path relativizes against the worktree itself.
      expect(cloud.calls.at(-1)).toMatchObject({ expected_files: ['src/c.ts'] });
    } finally {
      await harness.close();
      await routed.close();
    }
  });

  it('errors when a named workspace checkout no longer exists', async () => {
    const gone = temporaryDirectory('concord-gone-');
    mkdirSync(join(gone, '.git'));
    const workspaceId = workspaceIdForRoot(gone);
    rmSync(gone, { recursive: true, force: true });
    const routed = createCloudProxyServer(session, (target) => connectCloud(target));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await routed.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    try {
      const before = cloud.requests.length;
      const result = await harness.callTool({
        name: 'inspect_work',
        arguments: { workspace_id: workspaceId },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('not available');
      // The call never silently rerouted into the startup project.
      expect(cloud.requests.length).toBe(before);
    } finally {
      await harness.close();
      await routed.close();
    }
  });

  it('refuses a workspace_id outside CONCORD_ALLOWED_ROOTS', async () => {
    const allowed = temporaryDirectory('concord-allowed-');
    const other = temporaryDirectory('concord-denied-repo-');
    mkdirSync(join(other, '.git'));
    const routed = createCloudProxyServer(session, (target) => connectCloud(target), {
      CONCORD_ALLOWED_ROOTS: allowed,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await routed.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    try {
      const before = cloud.requests.length;
      const result = await harness.callTool({
        name: 'inspect_work',
        arguments: { workspace_id: workspaceIdForRoot(other) },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('not allowed');
      // The denied call never reached the cloud.
      expect(cloud.requests.length).toBe(before);

      // Calls without workspace_id are unaffected.
      await harness.callTool({ name: 'inspect_work', arguments: {} });
      expect(cloud.requests.at(-1)).toMatchObject({
        'x-concord-project': 'github.com/acme/app',
      });
    } finally {
      await harness.close();
      await routed.close();
    }
  });

  it('closes every project client when the server closes', async () => {
    const other = temporaryDirectory('concord-close-other-');
    mkdirSync(join(other, '.git'));
    const closedProjects: string[] = [];
    const routed = createCloudProxyServer(session, async (target) => {
      const cloudClient = await connectCloud(target);
      const closeClient = cloudClient.close.bind(cloudClient);
      cloudClient.close = async () => {
        closedProjects.push(target.projectKey);
        await closeClient();
      };
      return cloudClient;
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await routed.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    try {
      await harness.callTool({ name: 'inspect_work', arguments: {} });
      await harness.callTool({
        name: 'inspect_work',
        arguments: { workspace_id: workspaceIdForRoot(other) },
      });
    } finally {
      await harness.close();
      await routed.close();
    }

    expect(closedProjects).toHaveLength(2);
    expect(closedProjects).toEqual(
      expect.arrayContaining([
        session.projectKey,
        machineProjectKey('machine-1', realpathSync(other)),
      ]),
    );
  });

  it('connects afresh after a call through the client fails', async () => {
    let connects = 0;
    let broken = true;
    const flaky = createCloudProxyServer(session, async () => {
      connects += 1;
      const real = await connectCloud(session);
      // A client whose connection has gone: every call through it fails.
      if (broken) await real.close();
      return real;
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await flaky.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    expect((await harness.callTool({ name: 'start_work', arguments: {} })).isError).toBe(true);
    broken = false;
    expect((await harness.callTool({ name: 'start_work', arguments: {} })).isError).toBeFalsy();
    expect(connects).toBe(2);
    await harness.close();
  });

  it('asks for the bearer token on every request, so a refreshed one is used', async () => {
    let current = 'token-a';
    const rotating = { ...session, bearer: () => Promise.resolve(current) };
    const proxy = createCloudProxyServer(rotating, () => connectCloud(rotating));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await proxy.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    await harness.callTool({ name: 'start_work', arguments: {} });
    expect(cloud.requests.at(-1)?.authorization).toBe('Bearer token-a');
    current = 'token-b';
    await harness.callTool({ name: 'start_work', arguments: {} });
    expect(cloud.requests.at(-1)?.authorization).toBe('Bearer token-b');
    await harness.close();
  });

  it('answers a call with an error the model can read when the cloud is down', async () => {
    const down = createCloudProxyServer(session, () => Promise.reject(new Error('ECONNREFUSED')));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await down.connect(serverSide);
    const harness = new Client({ name: 'harness', version: '0.0.0' });
    await harness.connect(clientSide);

    const result = await harness.callTool({ name: 'start_work', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Concord Cloud could not be reached');
    await harness.close();
  });
});

describe('cloudSessionFor', () => {
  let home: string;
  let repo: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'concord-home-'));
    repo = mkdtempSync(join(tmpdir(), 'concord-repo-'));
    mkdirSync(join(repo, '.git'));
  });
  const credentials = { apiUrl: 'https://api.test', apiKey: 'k' };

  it('is undefined on a machine that is not linked', () => {
    writeCredentials({ HOME: home }, credentials);
    expect(cloudSessionFor(repo, { HOME: home }, undefined)).toBeUndefined();
    ensureMachineKey({ HOME: home }, () => 'm');
    writeUserConfig({ HOME: home }, { cloudLink: false });
    expect(cloudSessionFor(repo, { HOME: home }, undefined)).toBeUndefined();
  });

  it('combines the login, the machine and the folder’s project', async () => {
    writeCredentials({ HOME: home }, credentials);
    ensureMachineKey({ HOME: home }, () => 'm');
    const session = cloudSessionFor(repo, { HOME: home }, undefined);
    if (session === undefined) throw new Error('expected a cloud session');
    const { bearer, ...rest } = session;
    expect(await bearer()).toBe('k');
    expect(rest).toEqual({
      apiUrl: 'https://api.test',
      machineKey: 'm',
      // The fixture has no remote, so it is a project of its own on this machine.
      projectKey: machineProjectKey('m', repo),
      repoRoot: repo,
      checkoutRoot: repo,
      identity: undefined,
    });
  });
});
