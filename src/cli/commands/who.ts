import type { Command } from '@commander-js/extra-typings';

import { reachableAgents } from '../../domain/delivery.js';
import { whoLines } from '../../domain/presence-render.js';
import type { ArchivedOptions } from '../../domain/presence.js';
import { openContext } from '../context.js';
import { inCloud, runCloudWho } from './cloud-views.js';
import { parseWhoLimit, validateWhoOptions } from './who-options.js';

/** Render the presence roster: who is registered and how live they are. */
export function runWho(
  cwd: string,
  now: number = Date.now(),
  options: ArchivedOptions = {},
): string {
  const context = openContext(cwd);

  return [
    `Workspace: ${context.workspaceId} (${context.repoRoot})`,
    ...whoLines(
      context.repos.agents.list(),
      now,
      options,
      reachableAgents(context.repos.agentEndpoints.list(), now),
    ),
  ].join('\n');
}

export function registerWhoCommand(program: Command): void {
  program
    .command('who')
    .description('Show which agents are present and what they are working on')
    .option('--archived', 'List away and archived agents')
    .option('--limit <number>', 'Page size (default 20)', parseWhoLimit)
    .option('--cursor <cursor>', 'Next page cursor')
    .action(async (options) => {
      validateWhoOptions(options);
      const cloud = await inCloud(process.cwd(), (runtime) =>
        runCloudWho(runtime, Date.now(), options),
      );
      process.stdout.write(`${cloud ?? runWho(process.cwd(), Date.now(), options)}\n`);
    });
}
