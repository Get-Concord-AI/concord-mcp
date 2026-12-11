import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { t3Thread, type ThreadState } from '../../src/cloud/t3-thread.js';
import {
  readWakeAddress,
  recordWakeAddress,
  writeWakeAddress,
} from '../../src/cloud/wake-address.js';
import {
  messageToWakeFor,
  stillWaiting,
  WAKE_TEXT,
  wakeRecipient,
  type SentMessage,
  type WakeOutcome,
} from '../../src/cloud/wake.js';
import { writeUserConfig } from '../../src/config/user-config.js';
import type { AgentIdentity } from '../../src/domain/identity.js';

const RECIPIENT = 'claude-code:bbbb2222';
const IDENTITY: AgentIdentity = { agentId: RECIPIENT, kind: 'claude-code', origin: 'session' };
const SENT: SentMessage = {
  operation: 'prompt',
  status: 'sent',
  message_id: 'm-1',
  sender_agent_id: 'claude-code:aaaa1111',
  recipient_agent_id: RECIPIENT,
  unrequested_reply: false,
};
const MINUTE = 60_000;

let env: NodeJS.ProcessEnv;
beforeEach(() => {
  env = { HOME: mkdtempSync(join(tmpdir(), 'concord-wake-')) };
});

describe('recordWakeAddress', () => {
  const t3 = () => ({ ...env, CLAUDE_CODE_ENTRYPOINT: 't3-code', T3CODE_THREAD_ID: 'thread-1' });

  it('records the T3 thread a session runs in', () => {
    recordWakeAddress(t3(), IDENTITY);
    expect(readWakeAddress(env, RECIPIENT)).toMatchObject({ app: 't3-code', threadId: 'thread-1' });
  });

  it.each([
    // It inherits the thread of the Claude that ran it, which is not its own.
    ['another Claude run inside a T3 session', { CLAUDE_PID: '123' }, IDENTITY],
    ['a terminal opened inside T3', { CLAUDE_CODE_ENTRYPOINT: 'cli' }, IDENTITY],
    ['a session outside T3', { T3CODE_THREAD_ID: '' }, IDENTITY],
    ['another harness', {}, { ...IDENTITY, kind: 'codex' }],
    ['an id an operator chose', {}, { ...IDENTITY, origin: 'operator' as const }],
    ['a server that does not know its session', {}, undefined],
  ])('records nothing for %s', (_name, change, identity) => {
    recordWakeAddress({ ...t3(), ...change }, identity);
    expect(readWakeAddress(env, RECIPIENT)).toBeUndefined();
  });

  it('keeps count of its wakes when it reopens', () => {
    recordWakeAddress(t3(), IDENTITY);
    const address = readWakeAddress(env, RECIPIENT);
    if (address === undefined) throw new Error('not recorded');
    writeWakeAddress(env, { ...address, wokenAt: [1, 2] });
    recordWakeAddress(t3(), IDENTITY);
    expect(readWakeAddress(env, RECIPIENT)?.wokenAt).toEqual([1, 2]);
  });
});

describe('messageToWakeFor', () => {
  it('takes a prompt, and a reply that was asked for', () => {
    expect(messageToWakeFor(SENT)).toEqual(SENT);
    expect(messageToWakeFor({ ...SENT, operation: 'reply' })).toBeDefined();
  });

  it.each([
    ['a reply nobody asked for', { ...SENT, operation: 'reply', unrequested_reply: true }],
    ['one already delivered', { ...SENT, status: 'delivered' }],
    ['one to its own sender', { ...SENT, recipient_agent_id: SENT.sender_agent_id }],
    ['a note on a task', { operation: 'record', update_id: 'u-1' }],
    ['nothing', undefined],
  ])('passes over %s', (_name, result) => {
    expect(messageToWakeFor(result)).toBeUndefined();
  });
});

it('reads whether a message is waiting from inspect_work, and anything else as not', () => {
  const thread = (status: string) => ({ thread: [{ messageId: 'm-1', status }] });
  expect(stillWaiting(thread('sent'), 'm-1')).toBe(true);
  expect(stillWaiting(thread('delivered'), 'm-1')).toBe(false);
  expect(stillWaiting(thread('sent'), 'm-2')).toBe(false);
  expect(stillWaiting({ error: 'gone' }, 'm-1')).toBe(false);
});

describe('wakeRecipient', () => {
  /** Runs a wake against a thread in these states, one per check, reporting what it did. */
  async function wake(
    options: {
      readonly states?: readonly ThreadState[];
      readonly deliveredAfter?: number;
      readonly now?: number;
      readonly sendFails?: boolean;
    } = {},
  ): Promise<{ outcome: WakeOutcome | 'failed'; sent: string[]; waited: number[] }> {
    const { states = ['resting'], deliveredAfter = Infinity, now = 10 * MINUTE } = options;
    const sent: string[] = [];
    const waited: number[] = [];
    let checked = 0;
    const outcome = await wakeRecipient(SENT, {
      env,
      now: () => now,
      wait: (ms) => Promise.resolve(waited.push(ms)),
      waiting: () => Promise.resolve(waited.length <= deliveredAfter),
      thread: () => ({
        state: () => Promise.resolve(states[checked++] ?? states.at(-1) ?? 'resting'),
        send: (text) => {
          if (options.sendFails === true) return Promise.reject(new Error('refused'));
          sent.push(text);
          return Promise.resolve();
        },
      }),
    }).catch(() => 'failed' as const);
    return { outcome, sent, waited };
  }

  const closedInT3 = (wokenAt: number[] = []): void => {
    writeWakeAddress(env, {
      agentId: RECIPIENT,
      app: 't3-code',
      threadId: 'thread-1',
      cli: '/t3',
      wokenAt,
    });
  };

  it('wakes a closed session, and never with what the other agent wrote', async () => {
    closedInT3();
    expect(await wake()).toMatchObject({ outcome: 'woken', sent: [WAKE_TEXT] });
    expect(readWakeAddress(env, RECIPIENT)?.wokenAt).toEqual([10 * MINUTE]);
  });

  it('leaves a running session to receive it by itself', async () => {
    closedInT3();
    expect(await wake({ deliveredAfter: 0 })).toMatchObject({ outcome: 'not needed', sent: [] });
  });

  it('waits on a busy one, waking it only if it closes without receiving it', async () => {
    closedInT3();
    const busy = await wake({ states: ['busy', 'resting'] });
    expect(busy).toMatchObject({ outcome: 'woken', sent: [WAKE_TEXT] });
    expect(busy.waited).toHaveLength(2);
    expect(await wake({ states: ['busy'] })).toMatchObject({ outcome: 'gave up', sent: [] });
  });

  it('leaves one its user put away', async () => {
    closedInT3();
    expect(await wake({ states: ['dismissed'] })).toMatchObject({ outcome: 'cannot', sent: [] });
  });

  it('does nothing, and asks nothing, for one with no way to be woken', async () => {
    expect(await wake()).toEqual({ outcome: 'cannot', sent: [], waited: [] });
  });

  it('stays off when the user says so', async () => {
    closedInT3();
    writeUserConfig(env, { wakeSessions: false });
    expect(await wake()).toMatchObject({ outcome: 'off', sent: [] });
  });

  it('wakes a session at most once a minute, and six times an hour', async () => {
    const now = 100 * MINUTE;
    closedInT3([now - MINUTE / 2]);
    expect(await wake({ now })).toMatchObject({ outcome: 'gave up', sent: [] });
    closedInT3([6, 5, 4, 3, 2, 1].map((ago) => now - ago * MINUTE));
    expect(await wake({ now })).toMatchObject({ outcome: 'gave up', sent: [] });
    // Those have aged out an hour on.
    expect(await wake({ now: now + 60 * MINUTE })).toMatchObject({ outcome: 'woken' });
  });

  it('counts a wake that failed, so a broken one is not tried without end', async () => {
    closedInT3();
    expect(await wake({ sendFails: true })).toMatchObject({ outcome: 'failed' });
    expect(readWakeAddress(env, RECIPIENT)?.wokenAt).toHaveLength(1);
  });
});

describe('t3Thread', () => {
  const idle = {
    activeRunId: null,
    pendingRequestCount: 0,
    archived: false,
    settled: false,
    snoozed: false,
  };
  const showing = (change: object) => {
    const calls: (readonly string[])[] = [];
    const thread = t3Thread('/t3', 'thread-1', (cli, args) => {
      calls.push([cli, ...args]);
      return Promise.resolve(JSON.stringify({ thread: { ...idle, ...change }, messages: [] }));
    });
    return { thread, calls };
  };

  it.each([
    ['resting', {}],
    ['busy', { activeRunId: 'run-1' }],
    ['busy', { pendingRequestCount: 1 }],
    ['dismissed', { archived: true }],
    ['dismissed', { settled: true }],
    ['dismissed', { snoozed: true, activeRunId: 'run-1' }],
  ])('is %s when T3 shows %j', async (state, change) => {
    expect(await showing(change).thread.state()).toBe(state);
  });

  it('refuses to guess at a thread it cannot read', async () => {
    await expect(showing({ settled: undefined }).thread.state()).rejects.toThrow();
  });

  it('sends as one argument, so nothing in a message reaches a shell', async () => {
    const { thread, calls } = showing({});
    await thread.send('a; b $(c)');
    expect(calls).toEqual([['/t3', 'thread', 'send', 'thread-1', 'a; b $(c)']]);
  });
});
