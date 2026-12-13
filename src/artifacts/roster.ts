import type { Repositories } from '../db/index.js';
import { reachableAgents } from '../domain/delivery.js';
import { buildRoster, type PresenceEntry } from '../domain/presence.js';

/** Who is present in this store, counting the agents something can still wake. */
export function presentRoster(repos: Repositories, now: number = Date.now()): PresenceEntry[] {
  return buildRoster(repos.agents.list(), now, reachableAgents(repos.agentEndpoints.list(), now));
}
