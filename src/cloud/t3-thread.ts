import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { z } from 'zod';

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

/** Runs T3's CLI, resolving to what it printed. */
export type RunCli = (cli: string, args: readonly string[]) => Promise<string>;

const runCli: RunCli = async (cli, args) => {
  const { stdout } = await promisify(execFile)(cli, args, { timeout: CLI_TIMEOUT_MS });
  return stdout;
};

export function t3Thread(cli: string, threadId: string, run: RunCli = runCli): T3Thread {
  return {
    state: async () => {
      const shown = await run(cli, ['thread', 'show', threadId, '--json']);
      const { thread } = shownThread.parse(JSON.parse(shown));
      if (thread.archived || thread.settled || thread.snoozed) return 'dismissed';
      return thread.activeRunId !== null || thread.pendingRequestCount > 0 ? 'busy' : 'resting';
    },
    send: async (message) => {
      await run(cli, ['thread', 'send', threadId, message]);
    },
  };
}
