import type { Command } from '@commander-js/extra-typings';

import { writeArtifacts } from '../../artifacts/index.js';
import { handleCloseStaleTask } from '../../tools/task-lifecycle.js';
import { openContext } from '../context.js';

function parseExpectedVersion(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
    throw new Error(`Expected version must be a positive integer, got ${raw}.`);
  }
  return parsed;
}

/** Link a registered agent in `.concord/concord.db` to a workspace human owner. */
export function runOwnerRegister(cwd: string, agentId: string, ownerName: string): string {
  const normalizedAgentId = agentId.trim();
  if (normalizedAgentId.length === 0) {
    throw new Error('Agent id must be non-empty.');
  }
  const normalizedOwner = ownerName.trim();
  if (normalizedOwner.length === 0) {
    throw new Error('Owner name must be non-empty.');
  }

  const context = openContext(cwd);
  try {
    const transact = context.repos.db.transaction(() => {
      const existing = context.repos.agents.get(normalizedAgentId);
      if (existing === undefined) {
        throw new Error(
          `Agent ${normalizedAgentId} is not registered in this workspace. Register the agent first before assigning a human owner.`,
        );
      }
      if (existing.delegatedOwner !== null && existing.delegatedOwner !== normalizedOwner) {
        throw new Error(
          `Agent ${normalizedAgentId} is already registered to human owner ${existing.delegatedOwner}.`,
        );
      }
      if (existing.delegatedOwner === normalizedOwner) {
        return `Agent ${normalizedAgentId} is already registered as a delegate for human owner ${normalizedOwner}.`;
      }

      context.repos.agents.setDelegatedOwner(normalizedAgentId, normalizedOwner);
      return `Registered ${normalizedAgentId} as a delegate for human owner ${normalizedOwner}.`;
    });
    return transact.immediate();
  } finally {
    context.repos.db.close();
  }
}

/** Remove the human-owner delegate link from a registered agent. */
export function runOwnerUnregister(cwd: string, agentId: string): string {
  const normalizedAgentId = agentId.trim();
  if (normalizedAgentId.length === 0) {
    throw new Error('Agent id must be non-empty.');
  }

  const context = openContext(cwd);
  try {
    const transact = context.repos.db.transaction(() => {
      const existing = context.repos.agents.get(normalizedAgentId);
      if (existing === undefined) {
        throw new Error(`Agent ${normalizedAgentId} is not registered in this workspace.`);
      }
      if (existing.delegatedOwner === null) {
        return `Agent ${normalizedAgentId} has no human owner registered.`;
      }
      const previousOwner = existing.delegatedOwner;
      context.repos.agents.setDelegatedOwner(normalizedAgentId, null);
      return `Unregistered ${normalizedAgentId} from human owner ${previousOwner}.`;
    });
    return transact.immediate();
  } finally {
    context.repos.db.close();
  }
}

/** List registered agents that have a human-owner delegate assignment. */
export function runOwnerList(cwd: string): string {
  const context = openContext(cwd);
  try {
    const delegates = context.repos.agents
      .list()
      .filter((agent) => agent.delegatedOwner !== null)
      .map((agent) => `${agent.agentId} -> ${agent.delegatedOwner ?? ''}`);
    if (delegates.length === 0) {
      return 'No human-owner delegates registered.';
    }
    return delegates.join('\n');
  } finally {
    context.repos.db.close();
  }
}

/** Close a stale claimed task as a registered human-owner delegate. */
export function runOwnerClose(
  cwd: string,
  taskId: string,
  agentId: string,
  expectedVersion: number,
  reason: string,
): string {
  const normalizedReason = reason.trim();
  if (normalizedReason.length === 0) {
    throw new Error('Reason must be non-empty.');
  }

  const context = openContext(cwd);
  try {
    const result = handleCloseStaleTask(context.repos, {
      task_id: taskId,
      agent_id: agentId,
      expected_version: expectedVersion,
      reason: normalizedReason,
      outcome: 'closed',
    });
    writeArtifacts(context.concordPath, context.repos);
    return `Closed ${result.task.taskId} at version ${String(result.task.version)} via delegate ${agentId}.`;
  } finally {
    context.repos.db.close();
  }
}

export function registerOwnerCommand(program: Command): void {
  const owner = program.command('owner').description('Manage human-owner delegates');

  owner
    .command('register')
    .description('Register an existing agent as a delegate for a human owner')
    .argument('<agent-id>', 'Registered agent id to link')
    .requiredOption('--owner <name>', 'Human owner name')
    .action((agentId, options) => {
      const message = runOwnerRegister(process.cwd(), agentId, options.owner);
      process.stdout.write(`${message}\n`);
    });

  owner
    .command('unregister')
    .description('Remove a human-owner delegate link from an agent')
    .argument('<agent-id>', 'Registered agent id to unlink')
    .action((agentId) => {
      const message = runOwnerUnregister(process.cwd(), agentId);
      process.stdout.write(`${message}\n`);
    });

  owner
    .command('list')
    .description('List registered human-owner delegates')
    .action(() => {
      const output = runOwnerList(process.cwd());
      process.stdout.write(`${output}\n`);
    });

  owner
    .command('close')
    .description('Close a stale claimed task as a registered human-owner delegate')
    .argument('<task-id>', 'Task id to close')
    .requiredOption('--agent <agent-id>', 'Registered delegate agent id')
    .requiredOption('--expected-version <version>', 'Expected task version', parseExpectedVersion)
    .option(
      '--reason <text>',
      'Reason for closing the stale task',
      'Closed stale claim via owner delegate',
    )
    .action((taskId, options) => {
      const output = runOwnerClose(
        process.cwd(),
        taskId,
        options.agent,
        options.expectedVersion,
        options.reason,
      );
      process.stdout.write(`${output}\n`);
    });
}
