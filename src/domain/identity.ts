import { createHash } from 'node:crypto';

import { z } from 'zod';

/**
 * Who an agent is, derived rather than declared.
 *
 * One session is one agent. Every channel that registers presence — the MCP
 * server, the relay CLI, the SessionStart hooks — derives the same id from the
 * same session, so an agent's identity is the same string no matter which door
 * it came through. Before this module each door minted its own: the MCP surface
 * generated a random id that no delivery endpoint ever matched, so peer messages
 * to it failed `target_not_promptable` forever.
 */

/**
 * A client that reveals its session id in the environment of the processes it
 * spawns, and the kind it registers as.
 *
 * Kind and session id are read from the same entry on purpose. Reading them
 * independently let a Codex hook whose payload was missing fall through to
 * `CLAUDE_CODE_SESSION_ID` and register `codex:<hash of a Claude session>` — an
 * id belonging to no session at all. Pairing them makes that unrepresentable.
 */
export interface SessionSource {
  readonly kind: string;
  readonly envVar: string;
}

/**
 * Clients whose session id reaches a child process.
 *
 * Codex is deliberately absent: it spawns MCP servers with a scrubbed
 * environment (`HOME`, `LANG`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `TMPDIR`,
 * `USER` — no session id, not even `PWD`) and passes its session id on stdin to
 * hooks instead. Codex therefore resolves through `hookPayload`, never here.
 * Its MCP client stamps the same thread on `_meta.threadId` of each tool call;
 * that path is `resolveCodexRequestIdentity`, not a session source.
 * Vibe is absent for the same reason: its MCP children get a scrubbed
 * environment and hooks carry `session_id` on stdin.
 */
export const SESSION_SOURCES: readonly SessionSource[] = [
  { kind: 'claude-code', envVar: 'CLAUDE_CODE_SESSION_ID' },
  { kind: 'grok', envVar: 'GROK_SESSION_ID' },
  { kind: 'goose', envVar: 'AGENT_SESSION_ID' },
  { kind: 'openhands', envVar: 'CONCORD_OPENHANDS_CONVERSATION_ID' },
  // Hermes sets this for its hooks and terminal commands. Its MCP servers start
  // before any session and never see it; Hermes sessions resolve through hooks.
  { kind: 'hermes', envVar: 'HERMES_SESSION_ID' },
  // Copilot CLI hands its MCP servers the same id its hooks receive as `sessionId`.
  { kind: 'copilot-cli', envVar: 'COPILOT_AGENT_SESSION_ID' },
  // Set in Google Antigravity IDE environments (Windows, Linux, macOS).
  // Headless agy CLI does not pass these variables to child processes; sessions
  // there resolve through hookPayload (SessionStart / PreInvocation hooks).
  { kind: 'antigravity', envVar: 'ANTIGRAVITY_CONVERSATION_ID' },
  { kind: 'antigravity', envVar: 'ANTIGRAVITY_SESSION_ID' },
  // Junie is deliberately absent: its hooks docs pass session_id on stdin to
  // hook commands, and no JUNIE_SESSION_ID env var exists — Junie sessions
  // resolve through hookPayload.
];

/** How an identity was established, for diagnostics and error messages. */
export type IdentityOrigin = 'operator' | 'session' | 'hook';

export interface AgentIdentity {
  readonly agentId: string;
  readonly kind: string;
  readonly origin: IdentityOrigin;
}

/** The one field we need from any client's hook payload. */
const hookSessionSchema = z
  .object({
    session_id: z.string().optional(),
    sessionId: z.string().optional(),
    conversation_id: z.string().optional(),
    conversationId: z.string().optional(),
  })
  .loose();

const openCodeRequestMetaSchema = z
  .object({
    'ai.opencode/sessionID': z.string().trim().min(1),
  })
  .transform(({ 'ai.opencode/sessionID': sessionId }) => ({ sessionId }));

export type OpenCodeRequestIdentityMetadata = z.infer<typeof openCodeRequestMetaSchema>;

/**
 * Codex stamps the exec thread on `_meta.threadId`. `windowId`, `turn_id`,
 * `sessionId` and a nested `progressToken` are not that field.
 */
const codexRequestMetaSchema = z
  .object({
    threadId: z.string().trim().min(1),
  })
  .transform(({ threadId }) => ({ threadId }));

export type CodexRequestIdentityMetadata = z.infer<typeof codexRequestMetaSchema>;

/** Fields a harness may put on one MCP request. Absent fields were not usable. */
export interface RequestIdentityMetadata {
  readonly sessionId?: string;
  readonly threadId?: string;
}

/** Parse the OpenCode V2 session metadata at the MCP request boundary. */
export function parseOpenCodeRequestIdentityMetadata(
  input: unknown,
): OpenCodeRequestIdentityMetadata | undefined {
  const parsed = openCodeRequestMetaSchema.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

/** Parse `_meta.threadId` only. Any other Codex field is ignored. */
export function parseCodexRequestIdentityMetadata(
  input: unknown,
): CodexRequestIdentityMetadata | undefined {
  const parsed = codexRequestMetaSchema.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

/**
 * OpenCode session id and Codex thread id from the same `_meta` object.
 * Either field may be missing or malformed without dropping the other.
 */
export function parseRequestIdentityMetadata(input: unknown): RequestIdentityMetadata | undefined {
  const sessionId = parseOpenCodeRequestIdentityMetadata(input)?.sessionId;
  const threadId = parseCodexRequestIdentityMetadata(input)?.threadId;
  if (sessionId === undefined && threadId === undefined) return undefined;
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(threadId === undefined ? {} : { threadId }),
  };
}

/**
 * A stable agent id for one session of one client, e.g. `claude-code:4f2a91c7`.
 *
 * Hashed rather than truncated. Codex session ids are UUIDv7, whose leading hex
 * digits are a millisecond clock: the first eight advance only once per ~65
 * seconds, so truncating them gave two Codex sessions started in the same minute
 * the same id — and therefore the same inbox.
 */
export function agentIdForSession(kind: string, sessionId: string): string {
  return `${kind}:${createHash('sha256').update(sessionId).digest('hex').slice(0, 8)}`;
}

/**
 * OpenCode V2 supplies its opaque session id in MCP request metadata, not in
 * the server process environment or the model-visible tool arguments.
 */
export function resolveOpenCodeRequestIdentity(
  meta: RequestIdentityMetadata | undefined,
): AgentIdentity | undefined {
  const sessionId = meta?.sessionId;
  if (sessionId === undefined) return undefined;
  return {
    agentId: agentIdForSession('opencode', sessionId),
    kind: 'opencode',
    origin: 'session',
  };
}

/**
 * Codex identity for one tool call. The thread id is hashed the same way as
 * every other session id. No thread id means no identity: the caller keeps
 * the supplied `agent_id` fallback.
 */
export function resolveCodexRequestIdentity(
  meta: RequestIdentityMetadata | undefined,
): AgentIdentity | undefined {
  const threadId = meta?.threadId;
  if (threadId === undefined) return undefined;
  return {
    agentId: agentIdForSession('codex', threadId),
    kind: 'codex',
    origin: 'session',
  };
}

/**
 * Who this MCP request is.
 *
 * Codex setup writes `command = "concord-mcp"` and no `CONCORD_AGENT_KIND`,
 * and codex-cli scrubs the MCP environment, so a real Codex server has no
 * kind. `_meta.threadId` is read only then, or when the kind is `codex`.
 * Any other kind ignores that field, so a non-Codex client cannot be turned
 * into `codex:<hash>`. With no thread id, only an OpenCode server still
 * reads `ai.opencode/sessionID`.
 */
export function resolveRequestIdentity(
  meta: RequestIdentityMetadata | undefined,
  kind: string | undefined,
): AgentIdentity | undefined {
  const clientKind = kind?.trim();
  if (clientKind === undefined || clientKind === '' || clientKind === 'codex') {
    const codex = resolveCodexRequestIdentity(meta);
    if (codex !== undefined) return codex;
  }
  if (clientKind !== 'opencode') return undefined;
  return resolveOpenCodeRequestIdentity(meta);
}

/** An operator-chosen identity remains authoritative for every request. */
export function identityForRequest(
  session: AgentIdentity | undefined,
  request: AgentIdentity | undefined,
): AgentIdentity | undefined {
  return session?.origin === 'operator' ? session : (request ?? session);
}

/** The session sources for a client, when that client exposes any. */
function sourcesFor(kind: string | undefined): readonly SessionSource[] {
  // Only the OpenHands plugin binds this variable to its own server process.
  if (kind === undefined) return SESSION_SOURCES.filter((source) => source.kind !== 'openhands');
  return SESSION_SOURCES.filter((source) => source.kind === kind);
}

/**
 * Pull the session id out of a hook payload.
 *
 * Codex passes its session id on stdin rather than in the environment, so a
 * Codex hook has no other way to say which agent it is. Never throws: a hook
 * that cannot identify itself should fall through to the other strategies
 * rather than fail the tool call it is attached to.
 */
export function hookSessionId(rawJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  const result = hookSessionSchema.safeParse(parsed);
  if (!result.success) return undefined;
  const sessionId = (
    result.data.conversation_id ??
    result.data.conversationId ??
    result.data.session_id ??
    result.data.sessionId
  )?.trim();
  return sessionId === undefined || sessionId === '' ? undefined : sessionId;
}

/**
 * The raw session id this process runs in, from a hook payload or the
 * client's environment. Independent of `CONCORD_AGENT_ID`: an operator-named
 * agent still runs in one session at a time, and receipts are per session.
 */
export function resolveSessionId(
  env: NodeJS.ProcessEnv,
  options: ResolveIdentityOptions = {},
): string | undefined {
  if (options.hookPayload !== undefined) {
    const fromHook = hookSessionId(options.hookPayload);
    if (fromHook !== undefined) return fromHook;
  }
  for (const source of sourcesFor(options.kind)) {
    const sessionId = env[source.envVar]?.trim();
    if (sessionId !== undefined && sessionId !== '') return sessionId;
  }
  return undefined;
}

export interface ResolveIdentityOptions {
  /** Client the agent runs in. Selects which session source may be read. */
  kind?: string | undefined;
  /** Hook payload JSON, for clients that pass their session id on stdin. */
  hookPayload?: string | undefined;
}

/**
 * Work out which agent this process is, without being told by a model.
 *
 * Returns undefined rather than inventing an identity. A generated id would
 * look registered while being unreachable, which is the failure this module
 * exists to prevent — callers must handle "I don't know" explicitly.
 *
 * `CONCORD_AGENT_ID` wins so a human coordinating agents can name them
 * ("alpha", "reviewer") instead of reading generated slugs. It is set by
 * whoever launches the agent, never by the agent itself.
 */
export function resolveIdentity(
  env: NodeJS.ProcessEnv,
  options: ResolveIdentityOptions = {},
): AgentIdentity | undefined {
  const kind = options.kind;

  const operator = env['CONCORD_AGENT_ID']?.trim();
  if (operator !== undefined && operator !== '') {
    return { agentId: operator, kind: kind ?? kindOf(operator), origin: 'operator' };
  }

  if (options.hookPayload !== undefined) {
    const sessionId = hookSessionId(options.hookPayload);
    if (sessionId !== undefined) {
      const hookKind = kind ?? 'claude-code';
      return { agentId: agentIdForSession(hookKind, sessionId), kind: hookKind, origin: 'hook' };
    }
  }

  // With a kind, only that client's sources are consulted; without one (the MCP
  // server, which is told nothing), take whichever source this process was
  // actually launched by.
  const candidates = sourcesFor(kind);
  for (const source of candidates) {
    const sessionId = env[source.envVar]?.trim();
    if (sessionId !== undefined && sessionId !== '') {
      return {
        agentId: agentIdForSession(source.kind, sessionId),
        kind: source.kind,
        origin: 'session',
      };
    }
  }
  return undefined;
}

/**
 * The identity of the MCP server process, from the environment its client gave it.
 *
 * `CONCORD_AGENT_KIND` is set in the server entry `concord setup` writes for a
 * client, and restricts the lookup to that client's own session variable. Without
 * it, the first session variable present wins, which is wrong whenever the client
 * was started from another harness's shell and inherited that harness's session id.
 */
export function resolveServerIdentity(env: NodeJS.ProcessEnv): AgentIdentity | undefined {
  const kind = env['CONCORD_AGENT_KIND']?.trim();
  return resolveIdentity(env, kind !== undefined && kind !== '' ? { kind } : {});
}

/**
 * A live session recorded out-of-band by a hook, keyed by the client pid a
 * server can check. Hooks fire in the session as it is now, so what they saw
 * is fresher than anything in the server's spawn-time environment: after a
 * `/resume` or `/clear`, the env keeps the abandoned session id while the
 * binding carries the resumed one.
 */
export interface LiveSessionBinding {
  agentId: string;
  kind: string;
}

export interface LiveSessionResolution {
  identity: AgentIdentity | undefined;
  /** Env identity and the live binding named different agents. */
  drifted: boolean;
}

/**
 * The identity a server should act as: the binding a hook recorded for its
 * client, when one exists. A binding only ever *corrects* an env identity —
 * with no env identity at all, naming one anyway would hand a caller proof it
 * never earned, so it keeps its unproven path instead. Two more guards keep
 * it that way: an operator-chosen identity stays authoritative, and a binding
 * belongs to this client only when it names the same kind — a nested client's
 * ancestor chain can include a process an outer session of another kind bound.
 */
export function liveSessionIdentity(
  env: AgentIdentity | undefined,
  binding: LiveSessionBinding | undefined,
): LiveSessionResolution {
  if (
    env === undefined ||
    binding === undefined ||
    env.origin === 'operator' ||
    binding.kind !== env.kind
  ) {
    return { identity: env, drifted: false };
  }
  const identity: AgentIdentity = {
    agentId: binding.agentId,
    kind: binding.kind,
    origin: 'hook',
  };
  return { identity, drifted: identity.agentId !== env.agentId };
}

/** The client prefix of an agent id, for ids supplied whole by an operator. */
function kindOf(agentId: string): string {
  const separator = agentId.indexOf(':');
  return separator === -1 ? 'unknown' : agentId.slice(0, separator);
}

/** What to tell a caller Concord cannot identify. */
export const UNRESOLVED_IDENTITY_MESSAGE =
  'Concord cannot tell which session you are. Run `concord inbox register` and pass the ' +
  'agent_id it prints, or set CONCORD_AGENT_ID before starting this session.';

/**
 * Which agent a tool call is acting as.
 *
 * A resolved session identity always beats a supplied one: a model must not be
 * able to act as, or send messages as, another agent by passing its id. The
 * supplied id is honoured only where Concord cannot see the session. Codex
 * reveals its thread as `_meta.threadId`; without that field, the id its hook
 * told the model remains the fallback.
 */
export function resolveActorId(
  session: AgentIdentity | undefined,
  supplied: string | undefined,
  kind?: string,
): string {
  if (session !== undefined) return session.agentId;
  const given = supplied?.trim();
  if (given !== undefined && given !== '') return given;
  if (kind === 'openclaw') {
    throw new Error('Pass agent_id: "openclaw:<your agent id>" on OpenClaw workflow calls.');
  }
  if (kind === 'amp') {
    throw new Error(
      'Amp does not tell Concord which thread you are. Pass the same agent_id, such as ' +
        '"amp:<short name>", on every Concord workflow call in this thread, and kind: "amp" to start_work.',
    );
  }
  throw new Error(UNRESOLVED_IDENTITY_MESSAGE);
}
