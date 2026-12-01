import type { AgentMessageEventRecord, AgentMessageRecord, Repositories } from '../db/index.js';
import { toReceipt, type Receipt } from '../domain/receipts.js';
import { inspectAgentCommunication, type AgentCommunicationView } from './agent-messages.js';

/**
 * Inbox privacy for inspect_work: an agent reads only messages it sent or
 * received. Inspecting another agent shows its presence, never its mail.
 *
 * The viewer is the session's own identity. Where Concord cannot see the
 * session (Codex scrubs its environment), the only id available is the one
 * the caller names, so an agent naming itself is trusted to be itself — the
 * same cooperative model every write uses there. Without any viewer, nothing
 * is shown. This keeps cooperating agents out of each other's mail; it is not
 * a security boundary (anyone with a shell can run `concord messages`).
 *
 * Reading is a side effect, but only for a viewer Concord identified from the
 * session itself. In an inbox only the incoming messages rendered as text
 * count as read. Inclusion in structured inbox history does not record a read.
 * A self-named viewer and a sender inspecting its outbox never change receipts.
 */

export interface Viewer {
  agentId: string;
  /** Identified from the session, not merely named by the caller. */
  verified: boolean;
}

export type MessageView = AgentMessageRecord & { receipt: Receipt };

function view(message: AgentMessageRecord): MessageView {
  return { ...message, receipt: toReceipt(message) };
}

function participates(message: AgentMessageRecord, viewer: string): boolean {
  return message.senderAgentId === viewer || message.recipientAgentId === viewer;
}

const INSPECT_MESSAGE_LIMIT = 10;

export function historyPreview<T extends AgentMessageRecord>(
  messages: readonly T[],
  requestedId?: string,
): readonly T[] {
  if (messages.length <= INSPECT_MESSAGE_LIMIT) return messages;
  const recent = [...messages]
    .sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.messageId.localeCompare(b.messageId),
    )
    .slice(-INSPECT_MESSAGE_LIMIT);
  if (requestedId === undefined || recent.some((m) => m.messageId === requestedId)) return recent;
  const requested = messages.find((m) => m.messageId === requestedId);
  return requested ? [requested, ...recent.slice(1)] : recent;
}

function isLiveMessage(message: AgentMessageRecord): boolean {
  return message.status !== 'replied' && message.status !== 'failed';
}

function isUnread(message: AgentMessageRecord): boolean {
  return message.status === 'sent' || message.status === 'delivered';
}

/** Mark read what a verified `viewer` received among `messages`, returning them refreshed. */
function readOnInspect(
  repos: Repositories,
  viewer: Viewer,
  messages: readonly AgentMessageRecord[],
  requestedId?: string,
): AgentMessageRecord[] {
  if (!viewer.verified) return [...messages];
  const received = historyPreview(messages, requestedId)
    .filter((message) => message.recipientAgentId === viewer.agentId && isUnread(message))
    .map((message) => message.messageId);
  if (received.length === 0) return [...messages];
  const changed = new Map(
    repos.agentMessages
      .markReadByInspect(viewer.agentId, received)
      .map((message) => [message.messageId, message]),
  );
  return messages.map((message) => changed.get(message.messageId) ?? message);
}

type AgentPresenceView = Omit<AgentCommunicationView, 'inbox' | 'outbox'>;

/**
 * Another agent sees presence only. Its inbox and outbox are left out rather
 * than sent empty, so a caller cannot mistake hidden mail for no mail.
 */
export type AgentInboxView =
  | (AgentPresenceView & { private: true; messages: string })
  | (AgentPresenceView & { private: false; inbox: MessageView[]; outbox: MessageView[] });

export function privateMessagesNote(agentId: string): string {
  return (
    `Messages are private to ${agentId}; Concord does not show one agent another's inbox or outbox. ` +
    'For a message you sent, check its receipt with inspect_work message_id.'
  );
}

export interface AgentInboxInspection {
  communication: AgentInboxView;
  textInbox: MessageView[];
  nextInboxBefore: string | null;
}

function inboxPage(inbox: AgentMessageRecord[], cursor: RegExpExecArray | undefined) {
  // The inbox is ordered by (created_at, message_id). Locate the boundary in
  // full history so it still works if the boundary message expired or was answered.
  const boundary =
    cursor === undefined
      ? inbox.length
      : inbox.findIndex((message) => message.messageId === cursor[2]);
  if (boundary === -1) throw new Error('inbox_before must name a message in this inbox.');
  const live = inbox.slice(0, boundary).filter(isLiveMessage);
  const unreadOnly = cursor === undefined ? live.some(isUnread) : cursor[1] === 'unread';
  const eligible = unreadOnly ? live.filter(isUnread) : live;
  const messages = eligible.slice(-INSPECT_MESSAGE_LIMIT);
  const oldest = messages[0];
  return {
    messages,
    nextInboxBefore:
      eligible.length > messages.length && oldest !== undefined
        ? `${unreadOnly ? 'unread' : 'live'}:${oldest.messageId}`
        : null,
  };
}

export function inspectAgentInbox(
  repos: Repositories,
  agentId: string,
  viewer: Viewer,
  before?: string,
): AgentInboxInspection {
  const cursor = before === undefined ? undefined : /^(unread|live):(.+)$/su.exec(before);
  if (cursor === null) throw new Error('Use the inbox_before cursor returned by inspect_work.');
  const { inbox, outbox, ...presence } = inspectAgentCommunication(repos, agentId);
  if (viewer.agentId !== agentId) {
    return {
      communication: { ...presence, private: true, messages: privateMessagesNote(agentId) },
      textInbox: [],
      nextInboxBefore: null,
    };
  }

  function render(
    current: AgentCommunicationView,
    page: ReturnType<typeof inboxPage>,
  ): AgentInboxInspection {
    const history = current.inbox.map(view);
    const selected = new Set(page.messages.map((message) => message.messageId));
    return {
      communication: {
        ...current,
        private: false,
        inbox: history,
        outbox: current.outbox.map(view),
      },
      textInbox: history.filter(
        (message) => selected.has(message.messageId) && isLiveMessage(message),
      ),
      nextInboxBefore: page.nextInboxBefore,
    };
  }

  const page = inboxPage(inbox, cursor);
  if (!viewer.verified || !page.messages.some(isUnread)) {
    return render({ ...presence, inbox, outbox }, page);
  }
  // Select again under the write reservation: another inspector may already
  // have read the first page, or a sender may have committed a new message.
  return repos.db
    .transaction(() => {
      const latest = inspectAgentCommunication(repos, agentId);
      const selected = inboxPage(latest.inbox, cursor);
      const unread = selected.messages.filter(isUnread);
      if (unread.length === 0) return render(latest, selected);
      repos.agentMessages.markReadByInspect(
        agentId,
        unread.map((message) => message.messageId),
      );
      // A selected message can expire while recording reads. Keep its final
      // status in history and drop its body without substituting another message.
      return render(inspectAgentCommunication(repos, agentId), selected);
    })
    .immediate();
}

export interface ThreadView {
  requestedId: string;
  thread: MessageView[];
  events: AgentMessageEventRecord[];
}

/**
 * The parts of a thread `viewer` took part in; anything else does not exist
 * for it, and neither does any of it for a caller Concord cannot identify.
 */
export function inspectThread(
  repos: Repositories,
  messageId: string,
  viewer: Viewer | undefined,
): ThreadView {
  const notFound = new Error(
    `Agent message ${messageId} does not exist` +
      (viewer === undefined ? ', or this caller cannot be identified: pass your agent_id.' : '.'),
  );
  if (viewer === undefined || repos.agentMessages.get(messageId) === undefined) throw notFound;
  const visible = repos.agentMessages
    .listThread(messageId)
    .filter((message) => participates(message, viewer.agentId));
  if (!visible.some((message) => message.messageId === messageId)) throw notFound;
  const shown = readOnInspect(repos, viewer, visible, messageId);
  const ids = new Set(shown.map((message) => message.messageId));
  return {
    requestedId: messageId,
    thread: shown.map(view),
    events: [...ids].flatMap((id) => repos.agentMessages.listEvents(id)),
  };
}

/** A task's messages, reduced to the ones `viewer` sent or received. */
export function visibleTaskMessages(
  repos: Repositories,
  messages: readonly AgentMessageRecord[],
  viewer: Viewer | undefined,
): MessageView[] {
  if (viewer === undefined) return [];
  return readOnInspect(
    repos,
    viewer,
    messages.filter((message) => participates(message, viewer.agentId)),
  ).map(view);
}

/** The newest outbox receipts, one line each, for clients that show only text. */
export function outboxReceiptLines(
  outbox: readonly MessageView[],
  limit = INSPECT_MESSAGE_LIMIT,
): string {
  const recent = outbox.slice(-limit);
  if (recent.length === 0) return '';
  return (
    '\nSent:\n' +
    recent
      .map(
        (message) =>
          `- ${message.messageId} to ${message.recipientAgentId}: ${message.receipt.ticks}`,
      )
      .join('\n')
  );
}
