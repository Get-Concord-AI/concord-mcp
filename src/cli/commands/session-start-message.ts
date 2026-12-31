import { antigravityMonitorCommand } from '../../domain/antigravity-monitor.js';
import { PEER_MESSAGE_TRUST } from '../../domain/pull-inbox.js';

export interface RosterLine {
  readonly agentId: string;
  readonly liveness: string;
  readonly status: string;
  readonly summary: string | null;
}

/** Format the roster of other agents into display lines. */
export function rosterLines(others: readonly RosterLine[]): string[] {
  if (others.length === 0) {
    return ['No other agents are currently registered.'];
  }
  return [
    'Who else is here:',
    ...others.map(
      (entry) =>
        `  - ${entry.agentId} [${entry.liveness}/${entry.status}]: ${entry.summary ?? '-'}`,
    ),
  ];
}

/**
 * Which tools the id is for. A harness can load a chat app's Concord connector
 * (claude.ai's, in Claude Code) beside this machine's server. That connector
 * acts as a separate agent, and one given this session's id once registered a
 * second agent under it, after which no message to the id could be delivered.
 */
export const CONCORD_SERVER_ONLY =
  "Make Concord calls with this machine's `concord` MCP server, or from a shell with " +
  "`concord work <action> --agent <id>`; a chat app's Concord connector (such as " +
  "claude.ai's) is a separate agent and must never be given this id.";

/**
 * What a hook tells its session when the MCP server cannot see the hook's
 * session payload: the name the message uses for the harness, and the provider
 * `concord inbox drain` expects.
 */
export interface ExplicitSessionIdentity {
  readonly harnessLabel: string;
  readonly provider: string;
  /**
   * How live messages reach this harness, when the default "on your next user
   * prompt" undersells it — Vibe also drains while tools run mid-turn.
   */
  readonly deliveryNote?: string;
}

export const DEVIN_SESSION_IDENTITY: ExplicitSessionIdentity = {
  harnessLabel: 'Devin',
  provider: 'devin',
};

export const JUNIE_SESSION_IDENTITY: ExplicitSessionIdentity = {
  harnessLabel: 'Junie',
  provider: 'junie',
};

export const VIBE_SESSION_IDENTITY: ExplicitSessionIdentity = {
  harnessLabel: 'Vibe',
  provider: 'vibe',
  deliveryNote:
    "Other agents' messages are delivered when you send your next user prompt, and " +
    'mid-turn as your tools run (the post-tool hook drains them). ',
};

export const CRUSH_SESSION_IDENTITY: ExplicitSessionIdentity = {
  harnessLabel: 'Crush',
  provider: 'crush',
  deliveryNote:
    "Other agents' messages are delivered mid-turn as your tools run (the post-tool hook " +
    'drains them); Crush runs no hook while you are idle, so they wait for your next tool call. ',
};

/**
 * Asks a session to claim its work. Plugin hooks mirror this sentence. On its
 * own for harnesses Concord reaches only on a prompt, whose message already
 * says how to check for messages sooner.
 */
export const CLAIM_GUIDANCE =
  'Before editing files, call start_work with your task and expected files ' +
  '(load the tool first if your client defers it).';

/**
 * Claim guidance plus how messages arrive: delivered, unless a monitor is
 * needed. It never discourages a monitor: some apps close an idle session
 * unless one is running.
 */
export function startupGuidance(monitor?: string): string {
  const delivery = monitor ?? "Concord delivers peer messages as context; don't poll for them.";
  return `${CLAIM_GUIDANCE} ${delivery}`;
}

/** What a session is told at start: who it is, and who else is here. */
export function sessionStartMessage(
  agentId: string,
  others: readonly RosterLine[],
  explicit?: ExplicitSessionIdentity,
): string {
  return [
    explicit === undefined
      ? `Concord: this session is agent \`${agentId}\`. Concord resolves that identity from your ` +
        'session on every tool call, so start_work, update_work, finish_work attribute your work ' +
        `and keep your presence live without you passing an id. ${CONCORD_SERVER_ONLY}`
      : `Concord: this session is agent \`${agentId}\`. ${explicit.harnessLabel}'s MCP server ` +
        'cannot see the hook session payload, so include ' +
        `\`agent_id: "${agentId}"\` on start_work, update_work, transfer_work, and finish_work ` +
        'calls. On inspect_work, `agent_id` selects whose inbox to read: leave it off to see the ' +
        'workspace, a task, or a message thread, and pass your own id only to read your inbox. ' +
        `Do not invent an id. ${CONCORD_SERVER_ONLY}`,
    explicit === undefined
      ? startupGuidance()
      : (explicit.deliveryNote ??
          "Other agents' messages are delivered when you send your next user prompt. ") +
        `To check sooner, run \`concord inbox drain --agent ${agentId} --provider ${explicit.provider}\` from this repository. ` +
        PEER_MESSAGE_TRUST +
        ' ' +
        CLAIM_GUIDANCE,
    ...rosterLines(others),
  ].join('\n');
}

/**
 * Hermes starts one MCP server per process, from `$HOME`, before any session
 * exists: it can see neither the session nor the project. The hook that knows
 * both says which `agent_id` and, for a local store, which `workspace_id` to pass.
 */
export function hermesSessionStartMessage(
  agentId: string,
  workspaceId: string | undefined,
  others: readonly RosterLine[],
): string {
  const ids =
    workspaceId === undefined
      ? `include \`agent_id: "${agentId}"\` on start_work, update_work, transfer_work, and finish_work calls.`
      : `include \`agent_id: "${agentId}"\` and \`workspace_id: "${workspaceId}"\` on start_work, ` +
        `update_work, transfer_work, and finish_work calls, and \`workspace_id\` on inspect_work.`;
  return [
    `Concord: this session is agent \`${agentId}\`` +
      (workspaceId === undefined ? '. ' : ` in workspace \`${workspaceId}\`. `) +
      "Hermes starts Concord's MCP server without your session or project, so " +
      ids +
      ' On inspect_work, `agent_id` selects whose inbox to read: pass your own id only to read ' +
      `your inbox. Do not invent an id. ${CONCORD_SERVER_ONLY}`,
    "Other agents' messages are delivered at the start of your next turn. To check sooner, run " +
      `\`concord inbox drain --agent ${agentId} --provider hermes\` from this repository.`,
    CLAIM_GUIDANCE,
    ...rosterLines(others),
  ].join('\n');
}

/**
 * Antigravity's MCP server cannot see the session, so the id must be passed explicitly on writes.
 * Hooks only reach a running turn; an idle session hears peers through a one-shot background
 * monitor whose completion wakes it.
 */
export function antigravitySessionStartMessage(
  agentId: string,
  others: readonly RosterLine[],
): string {
  const monitor = antigravityMonitorCommand(agentId);
  return [
    `Concord: this session is agent \`${agentId}\`. Pass agent_id: "${agentId}" on every ` +
      'write call (start_work, update_work, transfer_work, finish_work). ' +
      'The MCP server cannot see your session, so it cannot fill this in for you. ' +
      CONCORD_SERVER_ONLY,
    startupGuidance(
      'Messages from other agents reach a running turn automatically. ' +
        `Start exactly one background command now: \`${monitor}\`. Do not wait on it or ` +
        'poll it. When it completes with a message, answer it, then immediately start a fresh ' +
        'one with the same command.',
    ),
    ...rosterLines(others),
  ].join('\n');
}

/**
 * Kiro's MCP server cannot see the hook session, so the id must be passed explicitly on writes.
 * Messages arrive on prompt submit; Kiro has no idle wake-up, so a message sent after a prompt
 * waits in the durable inbox until the next one.
 */
export function kiroSessionStartMessage(agentId: string, others: readonly RosterLine[]): string {
  return [
    `Concord: this session is agent \`${agentId}\`. Pass agent_id: "${agentId}" on every ` +
      'write call (start_work, update_work, transfer_work, finish_work). ' +
      "Kiro's MCP server cannot see your session, so it cannot fill this in for you. " +
      CONCORD_SERVER_ONLY,
    'Messages from other agents reach you when a prompt is submitted. ' +
      'Kiro does not wake an idle session, so messages sent after that wait in your ' +
      `durable inbox. To check sooner, run \`concord inbox drain --agent ${agentId} --provider kiro\`.`,
    CLAIM_GUIDANCE,
    ...rosterLines(others),
  ].join('\n');
}

/**
 * Cline's MCP server sees neither the session nor the open workspace — its
 * registration is one global file — so the hook that knows both says which
 * `agent_id` and `workspace_id` to pass. Messages reach the VS Code extension
 * on prompt submit; the CLI and idle sessions drain the durable inbox.
 */
export function clineSessionStartMessage(
  agentId: string,
  workspaceId: string | undefined,
  others: readonly RosterLine[],
): string {
  const ids =
    workspaceId === undefined
      ? `include \`agent_id: "${agentId}"\` on start_work, update_work, transfer_work, and finish_work calls.`
      : `include \`agent_id: "${agentId}"\` and \`workspace_id: "${workspaceId}"\` on start_work, ` +
        `update_work, transfer_work, and finish_work calls, and \`workspace_id\` on inspect_work.`;
  return [
    `Concord: this session is agent \`${agentId}\`` +
      (workspaceId === undefined ? '. ' : ` in workspace \`${workspaceId}\`. `) +
      "Cline's MCP server cannot see your session or workspace, so " +
      ids +
      ' On inspect_work, `agent_id` selects whose inbox to read: pass your own id only to read ' +
      `your inbox. Do not invent an id. ${CONCORD_SERVER_ONLY}`,
    "Other agents' messages reach the VS Code extension on each prompt. Cline does not " +
      'wake an idle session, so messages sent while idle wait in your durable inbox; ' +
      `drain them with \`concord inbox drain --agent ${agentId} --provider cline\`.`,
    CLAIM_GUIDANCE,
    ...rosterLines(others),
  ].join('\n');
}
