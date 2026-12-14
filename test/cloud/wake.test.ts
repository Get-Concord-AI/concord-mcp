import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { t3Thread, type ThreadState } from '../../src/cloud/t3-thread.js';
import {
  readWakeAddress,
  recordWakeAddress,
  wakePath,
  writeWakeAddress,
} from '../../src/cloud/wake-address.js';
import { claimWake } from '../../src/cloud/wake-limit.js';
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

  it("records the session's T3 data folder, when it was given one", () => {
    recordWakeAddress(t3(), IDENTITY);
    expect(readWakeAddress(env, RECIPIENT)).not.toHaveProperty('home');
    const home = join(tmpdir(), 'other-t3');
    recordWakeAddress({ ...t3(), T3CODE_HOME: home }, IDENTITY);
    expect(readWakeAddress(env, RECIPIENT)).toMatchObject({ home });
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

it('reads whether a message is waiting from inspect_work, and refuses to guess', () => {
  const thread = (status: string) => ({ thread: [{ messageId: 'm-1', status }] });
  expect(stillWaiting(thread('sent'), 'm-1')).toBe(true);
  expect(stillWaiting(thread('delivered'), 'm-1')).toBe(false);
  expect(stillWaiting(thread('sent'), 'm-2')).toBe(false);
  // A failed call answers with no thread, which says nothing about the message.
  expect(() => stillWaiting({ error: 'gone' }, 'm-1')).toThrow();
  expect(() => stillWaiting(undefined, 'm-1')).toThrow();
});

/** Makes each wake so far look this much older than it is. */
function age(ms: number): void {
  const dir = wakePath(env, RECIPIENT);
  for (const wake of readdirSync(dir)) {
    const at = new Date(Date.now() - ms);
    utimesSync(join(dir, wake), at, at);
  }
}

describe('claimWake', () => {
  it('allows one wake a minute', () => {
    expect(claimWake(env, RECIPIENT)).toBe(true);
    expect(claimWake(env, RECIPIENT)).toBe(false);
    expect(claimWake(env, 'claude-code:cccc3333')).toBe(true);
    age(MINUTE);
    expect(claimWake(env, RECIPIENT)).toBe(true);
  });

  it('allows six an hour, and drops those it no longer counts', () => {
    for (let wake = 0; wake < 6; wake += 1) {
      expect(claimWake(env, RECIPIENT)).toBe(true);
      age(MINUTE);
    }
    expect(claimWake(env, RECIPIENT)).toBe(false);
    age(60 * MINUTE);
    expect(claimWake(env, RECIPIENT)).toBe(true);
    expect(readdirSync(wakePath(env, RECIPIENT))).toEqual(['7']);
  });

  it('refuses when it cannot count', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'concord-wake-')), 'file');
    writeFileSync(file, '');
    expect(claimWake({ HOME: file }, RECIPIENT)).toBe(false);
  });
});

describe('wakeRecipient', () => {
  interface Run {
    readonly outcome: WakeOutcome;
    readonly sent: string[];
    readonly waited: number[];
  }

  /** Runs a wake against a thread in these states, one per look, reporting what it did. */
  async function wake(
    options: {
      readonly states?: readonly (ThreadState | 'unreadable')[];
      readonly waiting?: (looks: number) => boolean;
      readonly sendFails?: boolean;
      readonly onWait?: () => void;
    } = {},
  ): Promise<Run> {
    const { states = ['resting'], waiting = () => true } = options;
    const sent: string[] = [];
    const waited: number[] = [];
    let checked = 0;
    const outcome = await wakeRecipient(SENT, {
      env,
      wait: (ms) => {
        waited.push(ms);
        options.onWait?.();
        return Promise.resolve();
      },
      waiting: async () => Promise.resolve(waiting(waited.length)),
      thread: () => ({
        state: () => {
          const state = states[checked++] ?? states.at(-1) ?? 'resting';
          return state === 'unreadable'
            ? Promise.reject(new Error('T3 is restarting'))
            : Promise.resolve(state);
        },
        send: (text) => {
          if (options.sendFails === true) return Promise.reject(new Error('refused'));
          sent.push(text);
          return Promise.resolve();
        },
      }),
    });
    return { outcome, sent, waited };
  }

  const closedInT3 = (): void => {
    writeWakeAddress(env, {
      agentId: RECIPIENT,
      app: 't3-code',
      threadId: 'thread-1',
      cli: '/t3',
    });
  };

  it('wakes a closed session, and never with what the other agent wrote', async () => {
    closedInT3();
    expect(await wake()).toMatchObject({ outcome: 'woken', sent: [WAKE_TEXT] });
  });

  it('leaves a running session to receive it by itself', async () => {
    closedInT3();
    expect(await wake({ waiting: () => false })).toMatchObject({ outcome: 'not needed', sent: [] });
  });

  it('leaves one that received it while T3 was being asked', async () => {
    closedInT3();
    let asked = 0;
    expect(await wake({ waiting: () => ++asked === 1 })).toMatchObject({
      outcome: 'not needed',
      sent: [],
    });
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

  it('stays off when the user says so, even while one is waiting', async () => {
    closedInT3();
    const turnOff = (): void => {
      writeUserConfig(env, { wakeSessions: false });
    };
    expect(await wake({ onWait: turnOff })).toMatchObject({ outcome: 'off', sent: [] });
    expect(await wake()).toEqual({ outcome: 'off', sent: [], waited: [] });
  });

  it('sends one notice for messages from several agents at once', async () => {
    closedInT3();
    const runs = await Promise.all([wake(), wake(), wake()]);
    expect(runs.flatMap(({ sent }) => sent)).toEqual([WAKE_TEXT]);
    expect(runs.map(({ outcome }) => outcome).sort()).toEqual(['gave up', 'gave up', 'woken']);
  });

  it('keeps count of wakes when the session reopens', async () => {
    closedInT3();
    await wake();
    recordWakeAddress(
      { ...env, CLAUDE_CODE_ENTRYPOINT: 't3-code', T3CODE_THREAD_ID: 'thread-1' },
      IDENTITY,
    );
    expect(await wake()).toMatchObject({ outcome: 'gave up', sent: [] });
  });

  it('looks again after failing to read the thread or the message', async () => {
    closedInT3();
    expect(await wake({ states: ['unreadable', 'resting'] })).toMatchObject({ outcome: 'woken' });
    age(MINUTE);
    const offline = (looks: number): boolean => {
      if (looks === 1) throw new Error('offline');
      return true;
    };
    expect(await wake({ waiting: offline })).toMatchObject({ outcome: 'woken' });
  });

  it('counts a wake that failed, so a broken one is not tried without end', async () => {
    closedInT3();
    expect(await wake({ sendFails: true })).toMatchObject({ outcome: 'gave up', sent: [] });
    expect(readdirSync(wakePath(env, RECIPIENT))).toEqual(['1']);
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

  /** T3's command line as installed here: a script, or on Windows a batch file. */
  function showing(change: object, home?: string) {
    const dir = mkdtempSync(join(tmpdir(), 'concord t3-'));
    const log = join(dir, 'calls.jsonl');
    const script = join(dir, 't3.mjs');
    writeFileSync(
      script,
      `import { appendFileSync } from 'node:fs';
       const call = { args: process.argv.slice(2), home: process.env.T3CODE_HOME ?? null };
       appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + '\\n');
       console.log(${JSON.stringify(JSON.stringify({ thread: { ...idle, ...change } }))});`,
    );
    const windows = process.platform === 'win32';
    const cli = join(dir, windows ? 't3.cmd' : 't3');
    writeFileSync(
      cli,
      windows
        ? `@"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
      { mode: 0o755 },
    );
    return {
      thread: t3Thread(
        { cli, threadId: 'thread-1', home },
        { ...process.env, T3CODE_HOME: 'ours' },
      ),
      calls: () =>
        readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) =>
            z
              .object({ args: z.array(z.string()), home: z.string().nullable() })
              .parse(JSON.parse(line)),
          ),
    };
  }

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

  it("asks for none of the thread's messages, which may be too long to read", async () => {
    const { thread, calls } = showing({});
    await thread.state();
    expect(calls()[0]?.args).toEqual(['thread', 'show', 'thread-1', '--json', '--messages', '0']);
  });

  it('sends the notice as one argument', async () => {
    const { thread, calls } = showing({});
    await thread.send(WAKE_TEXT);
    expect(calls()[0]?.args).toEqual(['thread', 'send', 'thread-1', WAKE_TEXT]);
  });

  it("reaches the thread's own T3, not the one the sender runs under", async () => {
    const home = join(tmpdir(), 'other-t3');
    const elsewhere = showing({}, home);
    await elsewhere.thread.state();
    expect(elsewhere.calls()[0]?.home).toBe(home);

    const standard = showing({});
    await standard.thread.state();
    expect(standard.calls()[0]?.home).toBeNull();
  });
});
