import type { AgentMessageRecord, Repositories } from '../db/index.js';
import { receiverActive } from '../domain/delivery.js';
import { harnessConfigFor } from '../domain/harness-config.js';
import { renderPeerMessage } from '../domain/pull-inbox.js';

/** At most this many messages ride on one tool result. */
export const MESSAGE_NOTE_LIMIT = 5;
/** Further messages stop riding once their bodies pass this many characters. */
export const MESSAGE_NOTE_MAX_CHARS = 4_000;

/** Who a tool call acts as, and whether Concord could tell from the session. */
export interface MessageNoteCaller {
  agentId: string;
  /** True for the session's own identity; false for an `agent_id` the caller named. */
  verified: boolean;
}

export interface MessageNote {
  text: string;
  structured: {
    shown: {
      message_id: string;
      sender_agent_id: string;
      task_id: string | null;
      expects_reply: boolean;
      content: string;
    }[];
    waiting: number;
    read_with: string;
  };
}

/**
 * Whether something other than a tool result already puts this agent's
 * messages in front of its model: a live receiver, or hooks that drain them
 * during a busy turn. A Claude Code subagent's MCP calls act as its parent, so
 * taking messages here as well could hand them to the subagent instead.
 */
function deliveredElsewhere(repos: Repositories, agentId: string): boolean {
  const endpoint = repos.agentEndpoints.getByAgent(agentId);
  if (endpoint === undefined) return false;
  return receiverActive(endpoint) || harnessConfigFor(endpoint.provider)?.midTurnDelivery === true;
}

/** The oldest messages that fit in one note: always the first, then while within both limits. */
function selectForNote(pending: readonly AgentMessageRecord[]): AgentMessageRecord[] {
  const selected: AgentMessageRecord[] = [];
  let chars = 0;
  for (const message of pending) {
    if (selected.length >= MESSAGE_NOTE_LIMIT) break;
    if (selected.length > 0 && chars + message.content.length > MESSAGE_NOTE_MAX_CHARS) break;
    selected.push(message);
    chars += message.content.length;
  }
  return selected;
}

function readWith(agentId: string): string {
  return `inspect_work agent_id="${agentId}"`;
}

/**
 * Messages waiting for the caller, to append to a Concord tool result, so an
 * agent with no hook that drains its inbox hears about them on its next
 * Concord call instead of polling for them.
 *
 * The session's own identity is handed the messages, and they are recorded as
 * read in the same write transaction, so a hook or monitor draining at the
 * same moment cannot show them twice. An `agent_id` the caller only named is
 * told how many are waiting, never what they say, and nothing is marked read.
 */
export function takeMessageNote(
  repos: Repositories,
  caller: MessageNoteCaller,
): MessageNote | undefined {
  const { agentId } = caller;
  if (deliveredElsewhere(repos, agentId)) return undefined;
  if (!caller.verified) {
    repos.agentMessages.sweepStale();
    const waiting = repos.agentMessages.listPendingForRecipient(agentId).length;
    if (waiting === 0) return undefined;
    return {
      text:
        `${String(waiting)} Concord message(s) waiting for ${agentId}; ` +
        `read them with ${readWith(agentId)}.`,
      structured: { shown: [], waiting, read_with: readWith(agentId) },
    };
  }
  return repos.db
    .transaction((): MessageNote | undefined => {
      repos.agentMessages.sweepStale();
      const pending = repos.agentMessages.listPendingForRecipient(agentId);
      const selected = selectForNote(pending);
      if (selected.length === 0) return undefined;
      const read = new Set(
        repos.agentMessages
          .markReadByInspect(
            agentId,
            selected.map((message) => message.messageId),
          )
          .map((message) => message.messageId),
      );
      const shown = selected.filter((message) => read.has(message.messageId));
      if (shown.length === 0) return undefined;
      const waiting = pending.length - selected.length;
      const more =
        waiting === 0
          ? ''
          : `\n\n${String(waiting)} more waiting; read them with ${readWith(agentId)}.`;
      return {
        text:
          'New Concord message(s) for you:\n\n' +
          shown.map((message) => renderPeerMessage(message)).join('\n\n') +
          more,
        structured: {
          shown: shown.map((message) => ({
            message_id: message.messageId,
            sender_agent_id: message.senderAgentId,
            task_id: message.taskId,
            expects_reply: message.expectsReply,
            content: message.content,
          })),
          waiting,
          read_with: readWith(agentId),
        },
      };
    })
    .immediate();
}

/** `result` with any messages waiting for `caller` appended, as text and as `new_messages`. */
export function appendMessageNote<
  T extends {
    content: { type: 'text'; text: string }[];
    structuredContent?: Record<string, unknown>;
  },
>(result: T, repos: Repositories, caller: MessageNoteCaller): T {
  const note = takeMessageNote(repos, caller);
  if (note === undefined) return result;
  return {
    ...result,
    content: [...result.content, { type: 'text', text: note.text }],
    structuredContent: { ...result.structuredContent, new_messages: note.structured },
  };
}
