import { z } from 'zod';

import { execCommand } from '../install/spawn-command.js';

/**
 * A T3 Code thread, through T3's own command line. T3 closes a Claude session
 * minutes after it goes idle and opens it again for the thread's next message,
 * so a message is all it takes to wake one.
 */

const CLI_TIMEOUT_MS = 30_000;

const shownThread = z.object({
  thread: z.object({
    activeRunId: z.string().nullable(),
    pendingRequestCount: z.number(),
    archived: z.boolean(),
    settled: z.boolean(),
    snoozed: z.boolean(),
  }),
});

/**
 * `resting`: idle, and a message would start its next turn. `busy`: working, or
 * waiting for its user's answer. `dismissed`: its user put it away, so waking
 * it would undo that.
 */
export type ThreadState = 'resting' | 'busy' | 'dismissed';

export interface T3Thread {
  readonly state: () => Promise<ThreadState>;
  /** Sends the thread a message, which T3 marks as not typed by the user. */
  readonly send: (message: string) => Promise<void>;
}

/** Where a thread is, and the command line that reaches it. */
export interface T3ThreadAddress {
  readonly threadId: string;
  readonly cli: string;
  /** The data folder of the T3 it belongs to; without one, the command line's own. */
  readonly home?: string | undefined;
}

export function t3Thread(address: T3ThreadAddress, env: NodeJS.ProcessEnv): T3Thread {
  const { threadId, cli, home } = address;
  // The thread's T3, never the one this process happens to run under.
  const cliEnv = { ...env };
  if (home === undefined) delete cliEnv['T3CODE_HOME'];
  else cliEnv['T3CODE_HOME'] = home;
  const run = (...args: readonly string[]): Promise<string> =>
    execCommand(cli, ['thread', ...args], { env: cliEnv, timeout: CLI_TIMEOUT_MS });
  return {
    state: async () => {
      // Without its messages, which can be more than a child may print.
      const shown = await run('show', threadId, '--json', '--messages', '0');
      const { thread } = shownThread.parse(JSON.parse(shown));
      if (thread.archived || thread.settled || thread.snoozed) return 'dismissed';
      return thread.activeRunId !== null || thread.pendingRequestCount > 0 ? 'busy' : 'resting';
    },
    send: async (message) => {
      await run('send', threadId, message);
    },
  };
}
