import type { Command } from '@commander-js/extra-typings';

import { openContext } from '../context.js';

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
    const existing = context.repos.agents.get(normalizedAgentId);
    if (existing === undefined) {
      throw new Error(
        `Agent ${normalizedAgentId} is not registered in this workspace. Register the agent first before assigning a human owner.`,
      );
    }
    if (existing.owner !== null && existing.owner !== normalizedOwner) {
      throw new Error(
        `Agent ${normalizedAgentId} is already registered to human owner ${existing.owner}.`,
      );
    }
    if (existing.owner === normalizedOwner) {
      return `Agent ${normalizedAgentId} is already registered as a delegate for human owner ${normalizedOwner}.`;
    }

    context.repos.agents.setOwner(normalizedAgentId, normalizedOwner);
    return `Registered ${normalizedAgentId} as a delegate for human owner ${normalizedOwner}.`;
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
    const existing = context.repos.agents.get(normalizedAgentId);
    if (existing === undefined) {
      throw new Error(`Agent ${normalizedAgentId} is not registered in this workspace.`);
    }
    if (existing.owner === null) {
      return `Agent ${normalizedAgentId} has no human owner registered.`;
    }
    const previousOwner = existing.owner;
    context.repos.agents.setOwner(normalizedAgentId, null);
    return `Unregistered ${normalizedAgentId} from human owner ${previousOwner}.`;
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
      .filter((agent) => agent.owner !== null)
      .map((agent) => `${agent.agentId} -> ${agent.owner ?? ''}`);
    if (delegates.length === 0) {
      return 'No human-owner delegates registered.';
    }
    return delegates.join('\n');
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
}
