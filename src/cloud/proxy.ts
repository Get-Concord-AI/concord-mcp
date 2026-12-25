import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { existsSync, statSync } from 'node:fs';

import { z } from 'zod';

import {
  allowedRootsFromEnv,
  findRepoRoot,
  resolveExplicitRepoRoot,
  workspaceCheckoutPath,
} from '../config/paths.js';
import {
  identityForRequest,
  kindOf,
  parseOpenCodeRequestIdentityMetadata,
  type OpenCodeRequestIdentityMetadata,
} from '../domain/identity.js';
import { CONCORD_SERVER_INSTRUCTIONS } from '../install/instructions.js';
import { VERSION } from '../version.js';
import { takeNotice } from '../config/session-activity.js';
import { HttpClientTransport } from './http-transport.js';
import { keepReservations, type ReservationKeeper } from './reservations.js';
import { repoRelative, type CloudSession } from './session.js';
import { cloudProjectKeyForRoot } from './target.js';
import { messageToWakeFor, stillWaiting, wakeRecipient, type WakeDeps } from './wake.js';

export { cloudSessionFor, repoRelative, type CloudSession } from './session.js';

/**
 * Cloud mode for the MCP server: in a linked repository, `concord-mcp` forwards
 * the workflow tools to Concord Cloud instead of answering from SQLite.
 *
 * A proxy rather than pointing the harness at the cloud URL, because only this
 * process can see the session: it stamps the session's own agent onto every
 * write, as the local server does, so a model cannot act as a peer. It also
 * keeps the API key out of committed MCP config, and sends file paths relative
 * to the repository, the only form the cloud accepts.
 *
 * Proxied calls are not recorded by this package's telemetry: they are not
 * local operations, and Concord Cloud records its own usage.
 */

/** The tools that act as an agent, and so act as this session's. */
const WRITE_TOOLS = new Set(['start_work', 'update_work', 'transfer_work', 'finish_work']);

const toolArguments = z.record(z.string(), z.json());
type ToolArguments = z.infer<typeof toolArguments>;

/** A tool call's arguments as the cloud should receive them. */
export function forwardedArguments(
  tool: string,
  args: ToolArguments,
  session: Pick<CloudSession, 'identity' | 'repoRoot' | 'checkoutRoot' | 'requestIdentity'>,
  requestMeta?: OpenCodeRequestIdentityMetadata,
): ToolArguments {
  const forwarded: ToolArguments = {};
  for (const [name, value] of Object.entries(args)) {
    forwarded[name] =
      name.endsWith('files') && Array.isArray(value)
        ? value.map((item) => (typeof item === 'string' ? repoRelative(session, item) : item))
        : value;
  }

  // The session is the authority, as `resolveActorId` makes it locally.
  const identity = identityForRequest(session.identity, session.requestIdentity?.(requestMeta));
  if (identity !== undefined && WRITE_TOOLS.has(tool)) {
    forwarded['agent_id'] = identity.agentId;
    if (tool === 'start_work') forwarded['kind'] = identity.kind;
  }
  return forwarded;
}

/** Opens an MCP client session with the cloud's `/mcp`, as this repository and machine. */
export async function connectCloud(session: CloudSession, fetchImpl?: FetchLike): Promise<Client> {
  const transport = new HttpClientTransport(
    new URL(`${session.apiUrl.replace(/\/+$/, '')}/mcp`),
    {
      'x-concord-project': session.projectKey,
      'x-concord-machine': session.machineKey,
    },
    // The token is fetched per request, so a long session is never sent with
    // one that has expired since it connected.
    async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${await session.bearer()}`);
      return (fetchImpl ?? fetch)(input, { ...init, headers });
    },
  );
  const client = new Client({ name: 'concord-mcp', version: VERSION });
  await client.connect(transport);
  return client;
}

/** Which agent a call acts as, by the arguments sent; undefined for a read that does not say. */
function callerOf(
  tool: string,
  sent: ToolArguments,
  session: CloudSession,
): { readonly agentId: string; readonly kind: string } | undefined {
  // An agent a read names is the one read about, not the one reading.
  const agentId = WRITE_TOOLS.has(tool) ? sent['agent_id'] : session.identity?.agentId;
  if (typeof agentId !== 'string') return undefined;
  const kind = agentId === session.identity?.agentId ? session.identity.kind : kindOf(agentId);
  return { agentId, kind };
}

function failure(reason: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: `Concord Cloud could not be reached: ${reason}` }],
  };
}

/** Where one tool call goes: its cloud project and the roots its paths resolve against. */
interface CallRoute {
  readonly projectKey: string;
  readonly repoRoot: string;
  readonly checkoutRoot: string;
}

/**
 * The workspace roots `CONCORD_ALLOWED_ROOTS` permits, resolved the way
 * `WorkspaceManager` resolves them. Undefined means unrestricted; an empty
 * set denies every routed workspace, as it does locally.
 */
function computeAllowedRoots(env: NodeJS.ProcessEnv): Set<string> | undefined {
  const roots = allowedRootsFromEnv(env);
  return roots === undefined ? undefined : new Set(roots.map(resolveExplicitRepoRoot));
}

/**
 * The cloud project and path roots a tool call belongs to. A call that names
 * `workspace_id` — the id Concord's hooks and rules hand the agent — is
 * routed by it: the id decodes to a local checkout, whose project is computed
 * exactly as the server's own root would be, and whose root its file paths
 * are made relative to. The same `CONCORD_ALLOWED_ROOTS` restriction the
 * local workspace manager enforces applies before a root may be selected.
 * Anything else, including an id this machine cannot resolve, stays with the
 * project the server was started for. This is what lets a globally
 * registered server (Cline has no per-project MCP config) reach the project
 * its hook registered rather than wherever the client happened to launch the
 * process.
 */
function routeForArgs(
  session: CloudSession,
  args: ToolArguments,
  allowedRoots: Set<string> | undefined,
): CallRoute | { readonly denied: string } | { readonly error: string } {
  const unrouted: CallRoute = {
    projectKey: session.projectKey,
    repoRoot: session.repoRoot,
    checkoutRoot: session.checkoutRoot,
  };
  const workspaceId = args['workspace_id'];
  if (typeof workspaceId !== 'string') return unrouted;
  // Not a Concord workspace id at all: a foreign argument, ignored as before.
  const checkout = workspaceCheckoutPath(workspaceId);
  if (checkout === undefined) return unrouted;
  // A Concord id names a checkout explicitly, so one that moved or was removed
  // is an error — not a silent reroute into the project the server started for.
  if (!existsSync(checkout) || !statSync(checkout).isDirectory()) {
    return { error: `Workspace is not available on this machine: ${checkout}` };
  }
  // The primary checkout names the project and faces the allowlist; the
  // checkout itself — possibly a linked worktree — is what file paths are
  // made relative to.
  const root = findRepoRoot(checkout);
  if (allowedRoots !== undefined && !allowedRoots.has(root)) {
    return {
      denied: `Workspace root is not allowed: ${root}. Add it to CONCORD_ALLOWED_ROOTS.`,
    };
  }
  return {
    projectKey: cloudProjectKeyForRoot(root, session.machineKey),
    repoRoot: root,
    // The id's own checkout — possibly a linked worktree — roots the paths,
    // except when it names the primary checkout the session already serves:
    // then the session's worktree stays the root, as before.
    checkoutRoot: checkout === session.repoRoot ? session.checkoutRoot : checkout,
  };
}

/**
 * The stdio-facing server for cloud mode. It connects lazily, on the first
 * request, and again after a failure, so a cold or briefly unreachable API
 * costs one failed call rather than the whole session. One client per cloud
 * project: a `workspace_id` argument can move a call to another project, and
 * each project's `x-concord-project` header is fixed when its client connects.
 */
export function createCloudProxyServer(
  session: CloudSession,
  connect: (session: CloudSession) => Promise<Client>,
  env: NodeJS.ProcessEnv = process.env,
  /** Told of each message sent, to wake a recipient whose app has closed it. */
  wake: typeof wakeRecipient = wakeRecipient,
  /** Keeps the files of the agents served here reserved while they work. */
  keeper: ReservationKeeper = keepReservations({ ...session, fetch }, session.identity, env),
): McpServer {
  const server = new McpServer(
    { name: 'concord-mcp', version: VERSION },
    { instructions: CONCORD_SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );
  const allowedRoots = computeAllowedRoots(env);

  // One client per project, shared; dropped whenever a connection or a call
  // through it fails, so the next call connects afresh instead of reusing a
  // broken one. A tool's own error comes back as a result, never as a failure
  // here.
  const clients = new Map<string, Promise<Client>>();
  const forget = (projectKey: string, attempt: Promise<Client>): void => {
    if (clients.get(projectKey) === attempt) clients.delete(projectKey);
  };
  const clientFor = (projectKey: string): Promise<Client> => {
    const existing = clients.get(projectKey);
    if (existing !== undefined) return existing;
    const attempt = connect({ ...session, projectKey });
    clients.set(projectKey, attempt);
    attempt.catch(() => {
      forget(projectKey, attempt);
    });
    return attempt;
  };
  const withClient = async <T>(
    projectKey: string,
    use: (client: Client) => Promise<T>,
  ): Promise<T> => {
    const attempt = clientFor(projectKey);
    try {
      return await use(await attempt);
    } catch (error) {
      forget(projectKey, attempt);
      throw error;
    }
  };
  const closeClients = async (): Promise<void> => {
    const attempts = [...clients.values()];
    clients.clear();
    await Promise.allSettled(
      attempts.map(async (attempt) => {
        const client = await attempt;
        await client.close();
      }),
    );
  };
  const closeMcpServer = server.close.bind(server);
  // Calls being answered. One may be reserving files, so they end before a release.
  const calls = new Set<Promise<CallToolResult>>();
  server.close = async (): Promise<void> => {
    try {
      await Promise.allSettled(calls);
      await keeper.close();
      await closeMcpServer();
    } finally {
      await closeClients();
    }
  };

  const wakeDeps = (projectKey: string): WakeDeps => ({
    env,
    waiting: async (messageId) => {
      const shown = await withClient(projectKey, (client) =>
        client.callTool({ name: 'inspect_work', arguments: { message_id: messageId } }),
      );
      return stillWaiting(shown.structuredContent, messageId);
    },
  });

  server.server.setRequestHandler(ListToolsRequestSchema, () =>
    withClient(session.projectKey, (client) => client.listTools()),
  );

  const answer = async (request: CallToolRequest): Promise<CallToolResult> => {
    try {
      const { name } = request.params;
      const args = toolArguments.parse(request.params.arguments ?? {});
      const route = routeForArgs(session, args, allowedRoots);
      if ('denied' in route || 'error' in route) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'denied' in route ? route.denied : route.error }],
        };
      }
      const sending = forwardedArguments(
        name,
        args,
        { ...session, repoRoot: route.repoRoot, checkoutRoot: route.checkoutRoot },
        parseOpenCodeRequestIdentityMetadata(request.params._meta),
      );
      const result = CallToolResultSchema.parse(
        await withClient(route.projectKey, (client) =>
          client.callTool({ name, arguments: sending }),
        ),
      );
      const caller = callerOf(name, sending, session);
      if (caller !== undefined) {
        if (result.isError !== true) keeper.called(caller, name);
        const notice = takeNotice(caller.agentId, env);
        if (notice !== undefined) result.content.push({ type: 'text', text: notice });
      }
      const sent = name === 'update_work' && messageToWakeFor(result.structuredContent);
      // Not awaited: the message is sent, and its sender has work to do.
      if (sent) wake(sent, wakeDeps(route.projectKey)).catch(() => undefined);
      return result;
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  };

  server.server.setRequestHandler(CallToolRequestSchema, (request) => {
    const call = answer(request);
    calls.add(call);
    void call.finally(() => calls.delete(call));
    return call;
  });

  return server;
}
