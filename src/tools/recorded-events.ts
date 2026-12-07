import { z } from 'zod';

import {
  createEventRepository,
  type EventRepository,
  type Repositories,
  type ToolName,
} from '../db/index.js';

/**
 * The fields of a tool call the audit trail needs, parsed once at the boundary.
 *
 * An argument object is untrusted input: `unknown` dies at `callFieldsFromArgs`
 * and only these typed fields travel through the helpers afterwards. Each field
 * fails on its own - a value the handler's schema will reject must not blind the
 * trace to the rest of the call, because the failure the caller sees is the
 * handler's to report.
 */
export interface CallFields {
  /** The task the call names, when it names one. */
  taskId: string | null;
  /** The workspace the call names, when it names one. */
  workspaceId: string | undefined;
  /** The operation the call performs, when it names one (update_work's). */
  operation: string | null;
  /** The message a reply answers, when the call names one. */
  replyToMessageId: string | null;
}

const callFieldsSchema = z.looseObject({
  task_id: z.string().catch(''),
  workspace_id: z.string().catch(''),
  operation: z.string().catch(''),
  reply_to_message_id: z.string().catch(''),
});

/**
 * Parse a call's arguments into the typed fields above.
 *
 * Parsed rather than reached into, one field at a time: a malformed field is
 * read as absent and nothing untyped crosses this line.
 */
export function callFieldsFromArgs(args: unknown): CallFields {
  const parsed = callFieldsSchema.safeParse(args);
  const data = parsed.success
    ? parsed.data
    : { task_id: '', workspace_id: '', operation: '', reply_to_message_id: '' };
  const named = (value: string): string | null => (value === '' ? null : value);
  return {
    taskId: named(data.task_id),
    workspaceId: named(data.workspace_id) ?? undefined,
    operation: named(data.operation),
    replyToMessageId: named(data.reply_to_message_id),
  };
}

/**
 * An error's message only, exactly as the caller receives it.
 *
 * Never the stack or any attached property: those can carry a file path, a
 * configuration value, or a token that the caller does not see, and a persisted
 * event is read by more people than the caller that triggered it. What is
 * persisted is what the caller already received — if the message itself names a
 * path or a value, that is content the caller had, not extra disclosure.
 * Capped so one pathological message cannot bloat the log.
 *
 * Parsed at the boundary, so nothing `unknown` travels further than this line.
 */
export function errorMessage(error: unknown): string {
  const parsed = errorShapeSchema.safeParse(error);
  const message = parsed.success ? parsed.data.message : String(error);
  return message.slice(0, 500);
}

/** The only part of a thrown value this module reads. */
const errorShapeSchema = z.object({ message: z.string() });

/** The task a call works on, with the project its id belongs to. */
export interface CallTask {
  taskId: string;
  /** Task ids are unique per project only: the id never travels without its own. */
  project: string;
}

/**
 * The task a call works on: the one its args name, or the one its replied-to
 * message carries. Agents span a shared store, so a reply's task is in the
 * prompt's project, not always ours - the delivery path resolves it the same
 * way (agent-messages.ts), and the audit trail must agree with it.
 */
export function callTask(repos: Repositories, fields: CallFields): CallTask | null {
  if (fields.operation !== 'reply') {
    return fields.taskId === null ? null : { taskId: fields.taskId, project: repos.project };
  }
  const replyTo = fields.replyToMessageId;
  const parent = replyTo === null ? undefined : repos.agentMessages.get(replyTo);
  const taskId = fields.taskId ?? parent?.taskId ?? null;
  return taskId === null ? null : { taskId, project: parent?.project ?? repos.project };
}

/**
 * The event repository that owns a task's history. A task of another project
 * gets its failure event there: recording it here could attach it to an
 * unrelated task that happens to share the id across projects, and the task's
 * own history would show nothing.
 */
export function eventsForTask(repos: Repositories, task: CallTask | null): EventRepository {
  return task === null || task.project === repos.project
    ? repos.events
    : createEventRepository(repos.db, task.project);
}

/**
 * Where one call's audit trail lives.
 *
 * Resolved before the handler runs, so a failure recorded after an await lands
 * in the workspace the call pinned — never in whichever one happens to be active
 * when the call fails. update_work pins its writes the same way and for the same
 * reason: the client's folder may become the active workspace while a call is
 * awaiting, and a failure event written there would name a task that workspace
 * has never heard of. `notify` carries the same pin.
 */
export interface CallTrace {
  /**
   * Where the call's failure event belongs: the repository that owns the
   * task's history, which for a task in another project is that project's own
   * events - task ids are unique per project only.
   */
  events: EventRepository;
  /**
   * The task the call works on — the one its args name, or the one its
   * replied-to message carries. Resolved alongside the trace so every recording
   * path agrees; falls back to the args when a caller provides none.
   */
  taskId?: string | null;
  /** Tells clients work state changed, scoped to the pinned workspace. */
  notify?: () => void;
}

/**
 * Record one failed call into the trace it pinned, and never let the recording
 * itself change the outcome.
 *
 * `detail` is the caller-facing message, already narrowed at the boundary by
 * `errorMessage` - nothing untyped crosses this signature.
 *
 * A locked database or a full disk must not replace the caller's real error with
 * an event-write error - that would turn a diagnosable failure into a confusing
 * one, and it would make the audit trail the thing that broke the tool. A lost
 * event is recoverable; a masked error is not. The notification and the event are
 * independent concerns for the same reason: each is guarded on its own so
 * neither failure takes the other down with it.
 */
export function recordFailedCall(
  trace: CallTrace,
  tool: ToolName,
  taskId: string | null,
  detail: string,
): void {
  try {
    trace.events.record({
      taskId,
      tool,
      status: 'error',
      detail,
    });
  } catch {
    // The event is dropped; the caller still gets the original error.
  }
  try {
    // The event is a change to work state, so clients need the same
    // resource-changed notification a successful write triggers. Without it a
    // dashboard shows nothing until some unrelated write happens to notify, and
    // the failure just recorded stays invisible.
    trace.notify?.();
  } catch {
    // The notification is dropped; the caller still gets the original error.
  }
}

/**
 * Wrap a tool handler so a durable event is recorded whether it succeeds or
 * fails.
 *
 * Tool implementations record only on their success path, so a validation or
 * runtime throw reached the client but left no event behind — the dashboard and
 * audit trail then showed nothing for a call the user plainly saw fail. Wrapping
 * the dispatch makes every call that reaches a handler observable. (Arguments
 * the MCP SDK rejects against `inputSchema` are refused before this wrapper
 * exists — that seam is deliberately not covered here.)
 *
 * The error is re-thrown after recording, so the caller's failure response is
 * unchanged: recording must never turn a failure into a success, and it must
 * never swallow the original error.
 *
 * `handler` may return a promise; a rejection is a failure and gets the same
 * event, because an async tool that fails after doing partial work is exactly
 * the case an audit trail needs to see. Any parameters beyond `args` — the MCP
 * request metadata — travel through untouched, so the wrapped handler sees
 * exactly what it saw unwrapped. A handler that returns an error result instead
 * of throwing (update_work's delivery failures) is recorded where that result is
 * built: the wrapper sees a normal return and records nothing, so one failure
 * leaves exactly one event.
 */
export function withRecordedEvents(
  traceFor: (fields: CallFields) => CallTrace,
  fallbackFor: () => CallTrace,
): <A extends object, R extends unknown[], T extends object>(
  tool: ToolName,
  handler: (args: A, ...rest: R) => T | Promise<T>,
) => (args: A, ...rest: R) => T | Promise<T> {
  return <A extends object, R extends unknown[], T extends object>(
    tool: ToolName,
    handler: (args: A, ...rest: R) => T | Promise<T>,
  ) => {
    return (args: A, ...rest: R): T | Promise<T> => {
      // Parsed once at the boundary: only typed fields travel from here.
      const fields = callFieldsFromArgs(args);
      // Resolved before the handler runs: the pin must be the call's own
      // workspace, taken while the call still owns it. The fallback is resolved
      // at dispatch too - the workspace active at registration may be long gone.
      let trace = fallbackFor();
      try {
        trace = traceFor(fields);
      } catch {
        // The fallback trace stays; the handler will surface the real error.
      }
      const record = (detail: string): void => {
        recordFailedCall(trace, tool, trace.taskId ?? fields.taskId, detail);
      };
      let result: T | Promise<T>;
      try {
        result = handler(args, ...rest);
      } catch (error) {
        record(errorMessage(error));
        throw error;
      }
      if (result instanceof Promise) {
        return result.catch((error: unknown) => {
          record(errorMessage(error));
          throw error;
        });
      }
      return result;
    };
  };
}
