import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { openDatabase } from '../../src/db/connection.js';
import {
  createEventRepository,
  createRepositories,
  createTaskRepository,
  type EventRepository,
  type Repositories,
} from '../../src/db/index.js';
import type { AgentIdentity } from '../../src/domain/identity.js';
import { createServer } from '../../src/server.js';
import type { TelemetryRecorder } from '../../src/telemetry/events.js';
import {
  callFieldsFromArgs,
  errorMessage,
  recordFailedCall,
  withRecordedEvents,
  type CallTrace,
} from '../../src/tools/recorded-events.js';
import { WorkspaceManager } from '../../src/workspaces/manager.js';
import { workspaceIdForRoot } from '../../src/config/paths.js';

/** A trace over one repository, with an optional notification and task pin. */
function traceOf(events: EventRepository, notify?: () => void, taskId?: string | null): CallTrace {
  return {
    events,
    ...(taskId === undefined ? {} : { taskId }),
    ...(notify === undefined ? {} : { notify }),
  };
}

/**
 * An event repository whose write always fails, as a locked database would.
 *
 * Built over a real in-memory database with only the recorder replaced, so the
 * double needs no cast and satisfies the full repository type.
 */
function brokenEvents(): EventRepository {
  const events = createRepositories(openDatabase(':memory:')).events;
  return {
    record: () => {
      throw new Error('SQLITE_BUSY: database is locked');
    },
    listRecent: (limit: number) => events.listRecent(limit),
    list: () => events.list(),
    listByTask: (taskId: string) => events.listByTask(taskId),
  };
}

/** The thrown values these tests deal in, narrowed at the helper's boundary. */
const thrownSchema = z.union([z.instanceof(Error), z.string()]);

/**
 * Run a wrapped handler and return the value it threw or rejected with.
 *
 * The thrown value enters a Zod parse before it is returned, so nothing
 * `unknown` leaves this helper.
 */
async function thrownBy(call: () => unknown): Promise<z.infer<typeof thrownSchema>> {
  try {
    await call();
  } catch (error) {
    return thrownSchema.parse(error);
  }
  throw new Error('expected the call to throw');
}

describe('withRecordedEvents', () => {
  it('records a durable error event and re-throws the very same error', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const boom = new Error('the real failure');
    const wrapped = withRecordedEvents(
      () => traceOf(repos.events),
      () => traceOf(repos.events),
    )('start_work', () => {
      throw boom;
    });

    expect(await thrownBy(() => wrapped({ task_id: 'T1' }))).toBe(boom);

    const failures = repos.events.list().filter((event) => event.status === 'error');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.tool).toBe('start_work');
    expect(failures[0]?.taskId).toBe('T1');
    expect(failures[0]?.detail).toContain('the real failure');
  });

  it('re-throws the handler error even when recording the event throws', async () => {
    const boom = new Error('the real failure');
    const wrapped = withRecordedEvents(
      () => traceOf(brokenEvents()),
      () => traceOf(brokenEvents()),
    )('start_work', () => {
      throw boom;
    });

    // A lost event is recoverable; a masked error is not. The caller must see
    // the tool's own failure, never the recorder's.
    expect(await thrownBy(() => wrapped({ task_id: 'T1' }))).toBe(boom);
  });

  it('re-throws a rejected promise even when recording the event throws', async () => {
    const boom = new Error('the real async failure');
    const wrapped = withRecordedEvents(
      () => traceOf(brokenEvents()),
      () => traceOf(brokenEvents()),
    )('update_work', () =>
      // An async tool that fails after doing partial work is exactly the case
      // an audit trail needs to see, so the rejection path must be covered too.
      Promise.reject(boom),
    );

    expect(await thrownBy(() => wrapped({ task_id: 'T2' }))).toBe(boom);
  });

  it('re-throws a thrown value that is not an Error unchanged', async () => {
    // The contract is the caller's value, not merely its message: replacing it
    // would lose properties clients match on, like an error code.
    const wrapped = withRecordedEvents(
      () => traceOf(brokenEvents()),
      () => traceOf(brokenEvents()),
    )('start_work', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'plain string failure';
    });

    expect(await thrownBy(() => wrapped({ task_id: 'T1' }))).toBe('plain string failure');
  });

  it('records the rejection of an async handler too', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const wrapped = withRecordedEvents(
      () => traceOf(repos.events),
      () => traceOf(repos.events),
    )('update_work', () => Promise.reject(new Error('the real async failure')));

    await expect(wrapped({ task_id: 'T2' })).rejects.toThrow('the real async failure');
    const failures = repos.events.list().filter((event) => event.status === 'error');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.tool).toBe('update_work');
    expect(failures[0]?.taskId).toBe('T2');
  });

  it('records no event when the handler returns an error result', () => {
    // A returned error result is recorded where it is built (update_work's
    // delivery failures): the wrapper seeing a second event here would mean one
    // failure leaves two.
    const repos = createRepositories(openDatabase(':memory:'));
    const wrapped = withRecordedEvents(
      () => traceOf(repos.events),
      () => traceOf(repos.events),
    )('update_work', () => ({
      isError: true,
      content: [{ type: 'text', text: 'delivery refused' }],
    }));

    expect(wrapped({ task_id: 'T1' })).toMatchObject({ isError: true });
    expect(repos.events.list()).toHaveLength(0);
  });

  it('records into the events of the workspace the call pinned', () => {
    // The active workspace may change while a call awaits; the failure belongs
    // to the call's own workspace, where its task lives.
    const pinned = createRepositories(openDatabase(':memory:'));
    const current = createRepositories(openDatabase(':memory:'));
    const wrapped = withRecordedEvents(
      (fields) => (fields.taskId === 'T1' ? traceOf(pinned.events) : traceOf(current.events)),
      () => traceOf(current.events),
    )('update_work', () => {
      throw new Error('the real failure');
    });

    expect(() => wrapped({ task_id: 'T1' })).toThrow('the real failure');
    expect(pinned.events.list()).toHaveLength(1);
    expect(current.events.list()).toHaveLength(0);
  });

  it('resolves the trace at dispatch, before the call can move the active workspace', () => {
    // The bug class this pins: resolving at failure time follows whatever
    // workspace is active then — which the call itself or a concurrent one may
    // have changed. The failure belongs to the workspace in effect at dispatch.
    const first = createRepositories(openDatabase(':memory:'));
    const second = createRepositories(openDatabase(':memory:'));
    let active = first;
    const wrapped = withRecordedEvents(
      () => traceOf(active.events),
      () => traceOf(first.events),
    )('update_work', () => {
      active = second;
      throw new Error('the real failure');
    });

    expect(() => wrapped({ task_id: 'T1' })).toThrow('the real failure');
    expect(first.events.list()).toHaveLength(1);
    expect(second.events.list()).toHaveLength(0);
  });

  it('resolves the trace at dispatch for a rejected promise too', async () => {
    // Same pin, async path: the rejection continuation runs long after the
    // call's own workspace was in effect.
    const first = createRepositories(openDatabase(':memory:'));
    const second = createRepositories(openDatabase(':memory:'));
    let active = first;
    const wrapped = withRecordedEvents(
      () => traceOf(active.events),
      () => traceOf(first.events),
    )('update_work', () => {
      active = second;
      return Promise.reject(new Error('the real failure'));
    });

    await expect(wrapped({ task_id: 'T1' })).rejects.toThrow('the real failure');
    expect(first.events.list()).toHaveLength(1);
    expect(second.events.list()).toHaveLength(0);
  });

  it('records into the fallback when the trace itself cannot be resolved', async () => {
    // An unresolvable workspace id fails the call — but the failure the caller
    // sees must still leave a trace, in the server's own store. Resolving where
    // the audit trail lives is never allowed to swallow it.
    const fallbackEvents = createRepositories(openDatabase(':memory:')).events;
    const boom = new Error('Invalid workspace id: not-a-workspace');
    const wrapped = withRecordedEvents(
      () => {
        throw boom;
      },
      () => traceOf(fallbackEvents),
    )('update_work', () => {
      throw boom;
    });

    expect(await thrownBy(() => wrapped({ workspace_id: 'not-a-workspace' }))).toBe(boom);
    const failures = fallbackEvents.list().filter((event) => event.status === 'error');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.tool).toBe('update_work');
    expect(failures[0]?.taskId).toBeNull();
    expect(failures[0]?.detail).toContain('Invalid workspace id');
  });

  it('records under the task the trace resolved, not only one the args name', () => {
    // A reply may carry no task_id while the message it replies to names the
    // task; the trace resolves it at dispatch so every recording path agrees.
    const repos = createRepositories(openDatabase(':memory:'));
    const wrapped = withRecordedEvents(
      () => traceOf(repos.events, undefined, 'T-from-message'),
      () => traceOf(repos.events),
    )('update_work', () => {
      throw new Error('the real failure');
    });

    expect(() => wrapped({ operation: 'reply' })).toThrow('the real failure');
    const failures = repos.events.list().filter((event) => event.status === 'error');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.taskId).toBe('T-from-message');
  });

  it('notifies clients of the state change a failure event represents', () => {
    // A recorded failure is a change to work state; without the notification a
    // dashboard shows nothing until some unrelated write happens to notify.
    let notified = 0;
    const repos = createRepositories(openDatabase(':memory:'));
    const wrapped = withRecordedEvents(
      () =>
        traceOf(repos.events, () => {
          notified += 1;
        }),
      () => traceOf(repos.events),
    )('start_work', () => {
      throw new Error('the real failure');
    });

    expect(() => wrapped({ task_id: 'T1' })).toThrow('the real failure');
    expect(notified).toBe(1);
  });

  it('still notifies when the event itself could not be recorded', () => {
    // The notification is what makes a failure visible, so it must not depend
    // on the write succeeding.
    let notified = 0;
    const wrapped = withRecordedEvents(
      () =>
        traceOf(brokenEvents(), () => {
          notified += 1;
        }),
      () => traceOf(brokenEvents()),
    )('start_work', () => {
      throw new Error('the real failure');
    });

    expect(() => wrapped({ task_id: 'T1' })).toThrow('the real failure');
    expect(notified).toBe(1);
  });

  it('still writes the event when the notification throws', () => {
    // The notification and the event are independent: a failed notification
    // must not cost the audit trail its record of the failure.
    const repos = createRepositories(openDatabase(':memory:'));
    const wrapped = withRecordedEvents(
      () =>
        traceOf(repos.events, () => {
          throw new Error('ENOSPC: no space left on device');
        }),
      () => traceOf(repos.events),
    )('start_work', () => {
      throw new Error('the real failure');
    });

    expect(() => wrapped({ task_id: 'T1' })).toThrow('the real failure');
    const failures = repos.events.list().filter((event) => event.status === 'error');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.tool).toBe('start_work');
  });

  it('records no event for a call that succeeds', () => {
    // The tool records its own success event; the wrapper recording one too
    // would double every adoption in the audit trail.
    const repos = createRepositories(openDatabase(':memory:'));
    const wrapped = withRecordedEvents(
      () => traceOf(repos.events),
      () => traceOf(repos.events),
    )('start_work', () => ({
      content: [{ type: 'text', text: 'started' }],
    }));

    expect(wrapped({ task_id: 'T1' })).toEqual({
      content: [{ type: 'text', text: 'started' }],
    });
    expect(repos.events.list()).toHaveLength(0);
  });
});

describe('recordFailedCall', () => {
  it('records under the task the caller resolved, not only one the args name', () => {
    // A reply may carry no task_id while the message it replies to names the
    // task; the event belongs to that task, or the audit link is lost.
    const repos = createRepositories(openDatabase(':memory:'));
    recordFailedCall(traceOf(repos.events), 'update_work', 'T-from-message', 'boom');

    const failures = repos.events.list().filter((event) => event.status === 'error');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.taskId).toBe('T-from-message');
    expect(failures[0]?.tool).toBe('update_work');
    expect(failures[0]?.detail).toContain('boom');
  });

  it('never throws when the event itself cannot be recorded', () => {
    // A locked database must not turn a diagnosable failure the caller already
    // holds into a confusing new one.
    expect(() => {
      recordFailedCall(traceOf(brokenEvents()), 'update_work', 'T1', 'boom');
    }).not.toThrow();
  });
});

describe('callFieldsFromArgs', () => {
  it('reads a task id the call names', () => {
    expect(callFieldsFromArgs({ task_id: 'T1' }).taskId).toBe('T1');
  });

  it('returns null when there is no task id to attach the event to', () => {
    expect(callFieldsFromArgs({}).taskId).toBeNull();
    expect(callFieldsFromArgs(null).taskId).toBeNull();
    expect(callFieldsFromArgs('not an object').taskId).toBeNull();
    expect(callFieldsFromArgs({ task_id: '' }).taskId).toBeNull();
    expect(callFieldsFromArgs({ task_id: 42 }).taskId).toBeNull();
  });

  it('reads the workspace a call names and reports none otherwise', () => {
    expect(callFieldsFromArgs({ workspace_id: 'w1' }).workspaceId).toBe('w1');
    expect(callFieldsFromArgs({}).workspaceId).toBeUndefined();
    expect(callFieldsFromArgs({ workspace_id: '' }).workspaceId).toBeUndefined();
    expect(callFieldsFromArgs(null).workspaceId).toBeUndefined();
  });

  it('keeps one malformed field from erasing the others', () => {
    // A field the handler's schema will reject must not blind the trace to the
    // rest of the call: the failure the caller sees is the handler's to report.
    const fields = callFieldsFromArgs({ task_id: 'T1', workspace_id: 42 });
    expect(fields.taskId).toBe('T1');
    expect(fields.workspaceId).toBeUndefined();
  });
});

describe('errorMessage', () => {
  it('takes the message and nothing else from an Error', () => {
    const error = new Error('a path: /etc/passwd token abc123');
    expect(errorMessage(error)).toBe('a path: /etc/passwd token abc123');
  });

  it('never reads a stack, which can carry local file paths', () => {
    const error = new Error('boom');
    expect(errorMessage(error)).not.toContain('at ');
  });

  it('caps a pathological message so one cannot bloat the log', () => {
    expect(errorMessage(new Error('x'.repeat(5000)))).toHaveLength(500);
  });

  it('handles a thrown value that is not an Error', () => {
    expect(errorMessage('plain string')).toBe('plain string');
  });
});

/**
 * The MCP surface the wrapper dispatches, driven through a real client so the
 * recording is proved end to end. Every failure below is deterministic and
 * needs nothing from the environment.
 */
interface Harness {
  client: Client;
  server: ReturnType<typeof createServer>;
}

async function connect(
  repos: Repositories,
  identity?: AgentIdentity,
  telemetry?: TelemetryRecorder,
  onToolWrite?: () => void,
): Promise<Harness> {
  const server = createServer(repos, {
    ...(identity === undefined ? {} : { identity }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(onToolWrite === undefined ? {} : { onToolWrite }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'recording-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

async function close(harness: Harness): Promise<void> {
  await harness.client.close();
  await harness.server.close();
}

const operator = (agentId: string): AgentIdentity => ({
  agentId,
  kind: 'claude-code',
  origin: 'operator',
});

/** A throwaway repository root, with the `.git` marker a workspace needs. */
function repoDir(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `concord-mcp-${label}-`));
  mkdirSync(join(root, '.git'));
  return realpathSync(root);
}

describe('failed calls through the MCP server', () => {
  it('records a durable event and keeps the caller error unchanged', async () => {
    // Before this, a failed call reached the client but left no event, so the
    // dashboard showed nothing for a failure the user plainly saw.
    const repos = createRepositories(openDatabase(':memory:'));
    const harness = await connect(repos, operator('claude-code:one'));
    try {
      const result = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          task_id: 'TASK-nope',
          kind: 'decision',
          content: 'Recorded against nothing.',
        },
      });
      expect(result.isError).toBe(true);

      // The caller still sees the real failure, not a recording artifact.
      expect(JSON.stringify(result)).toContain('does not exist in this workspace');

      const failures = repos.events.list().filter((event) => event.status === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.tool).toBe('update_work');
      expect(failures[0]?.taskId).toBe('TASK-nope');
      expect(failures[0]?.detail).toContain('does not exist in this workspace');
    } finally {
      await close(harness);
    }
  });

  it('leaves exactly one event for a failed delivery, which returns rather than throws', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    let notified = 0;
    const harness = await connect(repos, operator('claude-code:one'), undefined, () => {
      notified += 1;
    });
    try {
      const started = await harness.client.callTool({
        name: 'start_work',
        arguments: { task_id: 'TASK-1', title: 'Self call', kind: 'claude-code' },
      });
      expect(started.isError).not.toBe(true);
      const notifiedBefore = notified;

      const result = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          to_agent_id: 'claude-code:one',
          task_id: 'TASK-1',
          content: 'Talking to myself.',
          idempotency_key: 'self-prompt',
        },
      });
      // The structured failure response is what the tool itself built: the
      // wrapper records alongside it and changes nothing.
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('"error_code":"unauthorized"');

      const failures = repos.events.list().filter((event) => event.status === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.tool).toBe('update_work');
      expect(failures[0]?.taskId).toBe('TASK-1');
      expect(failures[0]?.detail).toContain('cannot prompt itself');
      // The notification rides the recording: the failure notifies once.
      expect(notified - notifiedBefore).toBe(1);
    } finally {
      await close(harness);
    }
  });

  it('attaches a failed reply to the task its replied-to message names', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const alice = operator('claude-code:alice');
    const bob = operator('claude-code:bob');
    const harnessA = await connect(repos, alice);
    const harnessB = await connect(repos, bob);
    try {
      const fixtures: [Harness, string][] = [
        [harnessA, 'TASK-A'],
        [harnessB, 'TASK-B'],
      ];
      for (const [harness, taskId] of fixtures) {
        const started = await harness.client.callTool({
          name: 'start_work',
          arguments: { task_id: taskId, title: 'Fixture task', kind: 'claude-code' },
        });
        expect(started.isError).not.toBe(true);
      }

      const prompt = await harnessA.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          to_agent_id: 'claude-code:bob',
          task_id: 'TASK-A',
          content: 'Take this.',
          idempotency_key: 'alice-prompt',
        },
      });
      expect(prompt.isError).not.toBe(true);
      const sent = repos.agentMessages.listByAgent('claude-code:bob');
      expect(sent).toHaveLength(1);

      // Alice replies to a message addressed to Bob: refused as not the
      // recipient. The call names no task, but the message does.
      const reply = await harnessA.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'reply',
          reply_to_message_id: sent[0]?.messageId ?? '',
          content: 'Mine to answer.',
          idempotency_key: 'alice-reply',
        },
      });
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply)).toContain('is not the recipient');

      const failures = repos.events.list().filter((event) => event.status === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.tool).toBe('update_work');
      expect(failures[0]?.taskId).toBe('TASK-A');
      expect(failures[0]?.detail).toContain('is not the recipient');
    } finally {
      await close(harnessA);
      await close(harnessB);
    }
  });

  it('records a workspace that cannot be resolved instead of losing the failure', async () => {
    // The workspace id passes the input schema and fails while the call
    // resolves where its audit trail lives: the failure the caller sees must
    // still leave a trace, in the server's own store.
    const root = repoDir('badws');
    const manager = new WorkspaceManager(root);
    const server = createServer(manager.current().repos, {
      identity: operator('claude-code:one'),
      workspaceManager: manager,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'recording-test', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const result = await client.callTool({
        name: 'update_work',
        arguments: {
          task_id: 'TASK-1',
          kind: 'decision',
          content: 'Routed into the void.',
          workspace_id: 'not-a-workspace',
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('Invalid workspace id');

      const failures = manager
        .current()
        .repos.events.list()
        .filter((event) => event.status === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.tool).toBe('update_work');
      expect(failures[0]?.detail).toContain('Invalid workspace id');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('records into the workspace active at dispatch, not the one active at setup', async () => {
    // The fallback is resolved per call: a server that has since moved to
    // workspace B must not write a new failure back into workspace A's store.
    const aRoot = repoDir('dispatch-a');
    const bRoot = repoDir('dispatch-b');
    const manager = new WorkspaceManager(aRoot);
    const aEvents = manager.current().repos.events;
    const server = createServer(manager.current().repos, {
      identity: operator('claude-code:one'),
      workspaceManager: manager,
    });
    manager.select(workspaceIdForRoot(bRoot));
    const bEvents = manager.current().repos.events;

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'recording-test', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const result = await client.callTool({
        name: 'update_work',
        arguments: {
          task_id: 'TASK-1',
          kind: 'decision',
          content: 'Routed into the void.',
          workspace_id: 'not-a-workspace',
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('Invalid workspace id');

      expect(bEvents.list().filter((event) => event.status === 'error')).toHaveLength(1);
      expect(aEvents.list()).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps the pinned store when only the task lookup fails', async () => {
    // A reply whose replied-to message cannot be read: the selection succeeded,
    // so the event must stay with the workspace the call selected - the lookup
    // failure degrades the task id, never the store. The call names B while A is
    // the active workspace: without the pin the failure would fall back to A.
    const aRoot = repoDir('lookup-a');
    const bRoot = repoDir('lookup-b');
    let poisoned = false;
    const manager = new WorkspaceManager(aRoot, {
      open: (databaseFilename, project) => {
        const base = createRepositories(openDatabase(databaseFilename), project);
        return {
          ...base,
          agentMessages: {
            ...base.agentMessages,
            get: (messageId: string) => {
              if (poisoned) throw new Error('SQLITE_BUSY: database is locked');
              return base.agentMessages.get(messageId);
            },
          },
        };
      },
    });
    const aEvents = manager.current().repos.events;
    const server = createServer(manager.current().repos, {
      identity: operator('claude-code:one'),
      workspaceManager: manager,
    });
    manager.select(workspaceIdForRoot(bRoot));
    const bEvents = manager.current().repos.events;
    // Back to A: the call must name B only through its args, so the dispatch
    // starts with A active and any unpinned fallback is visible in the result.
    manager.select(workspaceIdForRoot(aRoot));

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'recording-test', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      poisoned = true;
      const result = await client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'reply',
          reply_to_message_id: 'MSG-missing',
          content: 'Mine to answer.',
          idempotency_key: 'lookup-failure',
          workspace_id: workspaceIdForRoot(bRoot),
        },
      });
      expect(result.isError).toBe(true);

      expect(bEvents.list().filter((event) => event.status === 'error')).toHaveLength(1);
      expect(bEvents.list().find((event) => event.status === 'error')?.detail).toContain(
        'SQLITE_BUSY',
      );
      expect(aEvents.list()).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('records a failed reply in the project its task belongs to', async () => {
    // Agents span a shared store: a message can name a task of another project.
    // Task ids are unique per project only, so the failure event belongs to that
    // project's history - recorded here it could attach to an unrelated task
    // that happens to share the id, while the task's own history shows nothing.
    const db = openDatabase(':memory:');
    const repos = createRepositories(db);
    for (const agentId of ['claude-code:alice', 'claude-code:bob']) {
      repos.agents.upsert({ agentId, kind: 'claude-code' });
    }
    createTaskRepository(db, 'project-a').create({
      taskId: 'TASK-FOREIGN',
      title: "Another project's task",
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
    });
    repos.agentMessages.create({
      messageId: 'MSG-foreign',
      project: 'project-a',
      taskId: 'TASK-FOREIGN',
      senderAgentId: 'claude-code:bob',
      recipientAgentId: 'claude-code:alice',
      replyToMessageId: null,
      content: 'Take this.',
      expectsReply: true,
      idempotencyKey: 'foreign-prompt',
    });
    const harness = await connect(repos, operator('claude-code:bob'));
    try {
      // Bob answers his own prompt, which only Alice may do: delivery refuses
      // it - and the event is the task's to show: it lands in project-a, with
      // this project's log left empty.
      const reply = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'reply',
          reply_to_message_id: 'MSG-foreign',
          content: 'Mine to answer.',
          idempotency_key: 'foreign-reply',
        },
      });
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply)).toContain('is not the recipient');

      const foreign = createEventRepository(db, 'project-a').list();
      expect(foreign.filter((event) => event.status === 'error')).toHaveLength(1);
      expect(foreign.find((event) => event.status === 'error')?.taskId).toBe('TASK-FOREIGN');
      expect(repos.events.list()).toHaveLength(0);
    } finally {
      await close(harness);
    }
  });

  it('keeps the delivery error when even the store cannot be resolved', async () => {
    // Resolving the task's own store runs statement preparations: a database
    // that refuses them - locked or closed - must not replace the delivery
    // error the caller is owed with an artifact of the recording.
    const db = openDatabase(':memory:');
    const repos = createRepositories(db);
    for (const agentId of ['claude-code:alice', 'claude-code:bob']) {
      repos.agents.upsert({ agentId, kind: 'claude-code' });
    }
    createTaskRepository(db, 'project-a').create({
      taskId: 'TASK-FOREIGN',
      title: "Another project's task",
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
    });
    repos.agentMessages.create({
      messageId: 'MSG-foreign',
      project: 'project-a',
      taskId: 'TASK-FOREIGN',
      senderAgentId: 'claude-code:alice',
      recipientAgentId: 'claude-code:bob',
      replyToMessageId: null,
      content: 'Take this.',
      expectsReply: true,
      idempotencyKey: 'foreign-prompt',
    });
    // Only repository creation fails on this database: prepared statements and
    // everything else keep working, so the reply reaches its own refusal.
    Object.defineProperty(db, 'prepare', {
      value: (): never => {
        throw new Error('SQLITE_MISUSE: database is closed');
      },
    });
    const harness = await connect(repos, operator('claude-code:bob'));
    try {
      // The reply contradicts its message, and its task lives elsewhere: the
      // refusal comes from the message context check, and that is what the
      // caller must receive.
      const reply = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'reply',
          reply_to_message_id: 'MSG-foreign',
          task_id: 'TASK-OTHER',
          content: 'Mine to answer.',
          idempotency_key: 'mismatch-reply',
        },
      });
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply)).toContain('does not match the original message context');
      expect(repos.events.list()).toHaveLength(0);
    } finally {
      await close(harness);
    }
  });

  it('a failing telemetry recorder cannot cost the caller the failure response', async () => {
    // Telemetry is decoration on the failure path: when it breaks, the caller
    // is still owed the structured failure, and the trail still gets one event.
    const repos = createRepositories(openDatabase(':memory:'));
    let telemetryDown = false;
    const telemetry: TelemetryRecorder = {
      taskPseudonym: () => null,
      recordOperation: () => {
        // Inert: this case is about the failure path.
      },
      recordEvent: () => {
        if (telemetryDown) throw new Error('telemetry collector is down');
      },
    };
    const harness = await connect(repos, operator('claude-code:one'), telemetry);
    try {
      const started = await harness.client.callTool({
        name: 'start_work',
        arguments: { task_id: 'TASK-1', title: 'Fixture task', kind: 'claude-code' },
      });
      expect(started.isError).not.toBe(true);

      telemetryDown = true;
      const result = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          to_agent_id: 'claude-code:one',
          task_id: 'TASK-1',
          content: 'Talking to myself.',
          idempotency_key: 'self-prompt',
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('"error_code":"unauthorized"');

      const failures = repos.events.list().filter((event) => event.status === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.detail).toContain('cannot prompt itself');
    } finally {
      await close(harness);
    }
  });

  it('a failing advisory cannot cost the caller the failure response', async () => {
    // The advisory chain reads the store to decorate a response; a failing read
    // must not swallow the failure response nor add a second event to the trail.
    const base = createRepositories(openDatabase(':memory:'));
    let poisoned = false;
    const repos: Repositories = {
      ...base,
      agentEndpoints: {
        ...base.agentEndpoints,
        getByAgent: (agentId: string) => {
          if (poisoned) throw new Error('SQLITE_BUSY: database is locked');
          return base.agentEndpoints.getByAgent(agentId);
        },
      },
    };
    const harness = await connect(repos, operator('claude-code:one'));
    try {
      const started = await harness.client.callTool({
        name: 'start_work',
        arguments: { task_id: 'TASK-1', title: 'Fixture task', kind: 'claude-code' },
      });
      expect(started.isError).not.toBe(true);

      poisoned = true;
      const result = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          to_agent_id: 'claude-code:one',
          task_id: 'TASK-1',
          content: 'Talking to myself.',
          idempotency_key: 'self-prompt',
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('"error_code":"unauthorized"');

      const failures = base.events.list().filter((event) => event.status === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.detail).toContain('cannot prompt itself');
    } finally {
      await close(harness);
    }
  });
});
