import { dirname } from 'node:path';

import type { Repositories, TaskRecord, TaskStatus } from '../db/index.js';
import { effectiveEndpointCapabilities } from '../domain/delivery.js';
import { detectOverlaps } from '../domain/overlap.js';
import { endpointPromptable, reachableAgents } from '../domain/delivery.js';
import { renderRosterLines } from '../domain/presence-render.js';
import {
  buildRoster,
  presentAgents,
  rosterCount,
  detectStaleClaims,
  type PresenceEntry,
  type StaleClaim,
} from '../domain/presence.js';
import { resolvePathsFromCheckout } from '../workspaces/overlap-paths.js';

export interface ActiveEntry {
  taskId: string;
  agent: string;
  agentId: string | null;
  assignedAgentId: string | null;
  status: string;
  version: number;
  updatedAt: string;
  branch: string;
  touches: string;
  parentTaskId: string | null;
}

export interface OverlapPair {
  a: string;
  b: string;
  reasons: string[];
}

export interface ReviewEntry {
  taskId: string;
  testsCount: number;
  guardrailsCount: number;
  openQuestionCount: number;
}

export interface OpenQuestionEntry {
  taskId: string;
  /** Pass as `answers` on an update_work answer to resolve this question. */
  questionId: number;
  question: string;
}

export interface CommunicationEntry {
  agentId: string;
  promptable: boolean;
  provider: string | null;
  capabilities: string[];
  /** When its session last stopped to wait on its user; null once it moved on. */
  awaitingUserSince: string | null;
}

/** A read-only snapshot of shared work-state: active claims, overlaps computed
 * live across all active tasks, and review-ready tasks with their open
 * questions. Rendered by both the CLI (`concord status`) and the
 * `get_work_state` MCP tool / `concord://work-state` resource. */
export interface StatusView {
  active: ActiveEntry[];
  overlaps: OverlapPair[];
  reviewReady: ReviewEntry[];
  openQuestions: OpenQuestionEntry[];
  /** Registered agents with derived liveness — "who is here and what they are
   * doing", most-live first. */
  presence: PresenceEntry[];
  olderAgentCount: number;
  /** Active claims whose owning agent has gone away or never registered. */
  staleClaims: StaleClaim[];
  /** Prompt addressability without exposing provider session handles. */
  communications: CommunicationEntry[];
}

const ACTIVE_STATUSES = [
  'assigned',
  'active',
  'blocked',
  'handoff_offered',
] as const satisfies readonly TaskStatus[];
const STATUS_VIEW_STATUSES = [
  ...ACTIVE_STATUSES,
  'review_ready',
] as const satisfies readonly TaskStatus[];

function touchesOf(task: TaskRecord): string {
  const values = task.modules.length > 0 ? task.modules : task.expectedFiles.map((f) => dirname(f));
  const unique = [...new Set(values.filter((v) => v !== '.' && v !== ''))];
  return unique.length > 0 ? unique.join(', ') : '-';
}

export function buildStatus(repos: Repositories, now: number = Date.now()): StatusView {
  // Status only renders active/review-ready tasks. Keep historical completed/closed
  // rows out of the hot path so long-lived workspaces do not pay to parse them.
  const tasks = repos.tasks.listByStatuses(STATUS_VIEW_STATUSES);
  const agents = repos.agents.list();
  const endpoints = repos.agentEndpoints.list();
  const reachable = reachableAgents(endpoints, now);
  const present = presentAgents(agents, now, reachable);
  const endpointsByAgent = new Map(
    endpoints.map((endpoint) => [endpoint.agentId, endpoint] as const),
  );
  const activeStatuses = new Set<TaskStatus>(ACTIVE_STATUSES);
  const active = tasks.filter((task) => activeStatuses.has(task.status));
  const pathsFromCheckout = resolvePathsFromCheckout(
    repos.checkoutRoot,
    active.map((task) => task.expectedFiles),
  );

  const overlaps: OverlapPair[] = [];
  // Overlap is symmetric. Scan only the upper triangle so every task pair is
  // evaluated once instead of A->B and B->A, and no deduplication set is needed.
  for (let index = 0; index < active.length; index += 1) {
    const task = active[index];
    if (task === undefined) continue;
    for (const warning of detectOverlaps(
      {
        taskId: task.taskId,
        expectedFiles: task.expectedFiles,
        modules: task.modules,
        domains: task.domains,
        riskTags: task.riskTags,
        parentTaskId: task.parentTaskId,
      },
      active,
      index + 1,
      { platform: process.platform, pathsFromCheckout },
    )) {
      overlaps.push({ a: task.taskId, b: warning.taskId, reasons: warning.reasons });
    }
  }

  const reviewTasks = tasks.filter((task) => task.status === 'review_ready');
  const latestReviews = new Map(
    repos.reviews
      .latestForTasks(reviewTasks.map((task) => task.taskId))
      .map((review) => [review.taskId, review] as const),
  );
  // Only unresolved question records count: an answered question leaves the
  // list even though the review packet that raised it still names it.
  const openQuestions: OpenQuestionEntry[] = repos.taskUpdates
    .listOpenQuestionsForTasks(reviewTasks.map((task) => task.taskId))
    .map((question) => ({
      taskId: question.taskId,
      questionId: question.id,
      question: question.content,
    }));
  const openQuestionCounts = new Map<string, number>();
  for (const entry of openQuestions) {
    openQuestionCounts.set(entry.taskId, (openQuestionCounts.get(entry.taskId) ?? 0) + 1);
  }
  const reviewReady: ReviewEntry[] = [];
  for (const task of reviewTasks) {
    const review = latestReviews.get(task.taskId);
    if (review === undefined) {
      continue;
    }
    reviewReady.push({
      taskId: task.taskId,
      testsCount: review.testsRun.length,
      guardrailsCount: review.guardrailsChecked.length,
      openQuestionCount: openQuestionCounts.get(task.taskId) ?? 0,
    });
  }

  const assignmentTimes = new Map(
    active
      .filter((task) => task.status === 'assigned')
      .map((task) => {
        const event = repos.ownershipEvents
          .listByTask(task.taskId)
          .findLast(
            (entry) =>
              entry.toStatus === 'assigned' &&
              entry.toVersion === task.version &&
              entry.toAgentId === task.assignedAgentId,
          );
        return [task.taskId, event?.createdAt ?? task.createdAt] as const;
      }),
  );

  return {
    active: active.map((task) => ({
      taskId: task.taskId,
      agent: task.agent ?? '-',
      agentId: task.agentId,
      assignedAgentId: task.assignedAgentId,
      status: task.status,
      version: task.version,
      updatedAt: task.updatedAt,
      branch: task.branch ?? '-',
      touches: touchesOf(task),
      parentTaskId: task.parentTaskId,
    })),
    overlaps,
    reviewReady,
    openQuestions,
    presence: buildRoster(present, now, reachable),
    olderAgentCount: agents.length - present.length,
    staleClaims: detectStaleClaims(active, agents, now, undefined, assignmentTimes),
    communications: present.map((agent) => {
      const endpoint = endpointsByAgent.get(agent.agentId);
      return {
        agentId: agent.agentId,
        promptable: endpointPromptable(endpoint, now),
        provider: endpoint?.provider ?? null,
        capabilities: effectiveEndpointCapabilities(endpoint, now),
        awaitingUserSince: endpoint?.awaitingUserSince ?? null,
      };
    }),
  };
}

export { renderRosterLines } from '../domain/presence-render.js';

function staleDetail(claim: StaleClaim): string {
  const seconds = String(claim.ageSeconds ?? 0);
  switch (claim.reason) {
    case 'agent-unregistered':
      return 'agent never registered';
    case 'agent-away':
      return `agent away ${seconds}s`;
    case 'assignment-unaccepted':
      return `assignment not accepted after ${seconds}s`;
    case 'unowned':
      return 'in progress with no owning agent';
  }
}

export function renderStatusText(view: StatusView): string {
  const lines = ['Concord workspace', '', "Who's here"];
  lines.push(...renderRosterLines(view.presence));
  lines.push(rosterCount(view.presence.length, view.olderAgentCount));

  lines.push('', 'Live prompting');
  if (view.communications.length === 0) {
    lines.push('  none');
  } else {
    for (const entry of view.communications) {
      lines.push(
        `  ${entry.agentId.padEnd(18)} ${entry.promptable ? 'promptable' : 'unreachable'}${entry.provider === null ? '' : ` via ${entry.provider}`}` +
          (entry.awaitingUserSince === null
            ? ''
            : `, waiting on its user since ${entry.awaitingUserSince}`),
      );
    }
  }

  lines.push('', 'Active work');
  if (view.active.length === 0) {
    lines.push('  none');
  } else {
    for (const entry of view.active) {
      const parent = entry.parentTaskId === null ? '' : `  (child of ${entry.parentTaskId})`;
      lines.push(
        `  ${entry.taskId.padEnd(10)} ${entry.status.padEnd(16)} v${String(entry.version).padEnd(4)} ${(entry.agentId ?? entry.assignedAgentId ?? entry.agent).padEnd(18)} ${entry.branch.padEnd(20)} activity: ${entry.updatedAt}  touches: ${entry.touches}${parent}`,
      );
    }
  }

  lines.push('', 'Potential overlaps');
  if (view.overlaps.length === 0) {
    lines.push('  none');
  } else {
    for (const overlap of view.overlaps) {
      lines.push(`  ${overlap.a} <-> ${overlap.b}: ${overlap.reasons.join('; ')}`);
    }
  }

  lines.push('', 'Stale claims');
  if (view.staleClaims.length === 0) {
    lines.push('  none');
  } else {
    for (const claim of view.staleClaims) {
      lines.push(
        `  ${claim.taskId.padEnd(10)} ${claim.agentId ?? 'no holder'} (${staleDetail(claim)})`,
      );
    }
  }

  lines.push('', 'Review ready');
  if (view.reviewReady.length === 0) {
    lines.push('  none');
  } else {
    for (const entry of view.reviewReady) {
      lines.push(
        `  ${entry.taskId.padEnd(10)} tests: ${String(entry.testsCount)}  guardrails: ${String(entry.guardrailsCount)}  open questions: ${String(entry.openQuestionCount)}`,
      );
    }
  }

  lines.push('', 'Open questions');
  if (view.openQuestions.length === 0) {
    lines.push('  none');
  } else {
    for (const entry of view.openQuestions) {
      lines.push(`  ${entry.taskId}  #${String(entry.questionId)}  "${entry.question}"`);
    }
  }

  return lines.join('\n');
}
