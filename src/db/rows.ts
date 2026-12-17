import { z } from 'zod';

/**
 * Row parsing lives here so the "never typecast" rule holds across the db layer:
 * every raw better-sqlite3 result enters as `unknown` and is narrowed by a Zod
 * schema into a typed, camelCased record. See CLAUDE.md.
 */

/** Lifecycle states a task can be in. */
export const taskStatusValues = [
  'proposed',
  'assigned',
  'active',
  'blocked',
  'handoff_offered',
  'handed_off',
  'review_ready',
  'complete',
  'closed',
] as const;
export type TaskStatus = (typeof taskStatusValues)[number];
const taskStatusSchema = z.enum(taskStatusValues);

/**
 * Tools this build can record as events (used for adoption tracking).
 *
 * The list types the write side: a caller can only record a name from it. The
 * read side does not validate against it - `EventRecord.tool` reports whatever
 * name the row holds, because the column is shared with rows other versions of
 * Concord wrote into the same store.
 */
export const toolNameValues = [
  'claim_work',
  'update_task',
  'handoff',
  'review_ready',
  'assign_task',
  'accept_task',
  'release_task',
  'expire_assignment',
  'reassign_task',
  'offer_handoff',
  'accept_handoff',
  'decline_handoff',
  'expire_handoff',
  'close_task',
  'reopen_task',
] as const;
export type ToolName = (typeof toolNameValues)[number];

/**
 * Outcomes this build can record as events.
 *
 * Like `toolNameValues`, this types the write side only: the read side accepts
 * any string the row holds (see `EventRecord.status`).
 */
export const eventStatusValues = ['success', 'error'] as const;
export type EventStatus = (typeof eventStatusValues)[number];

/** Parse a JSON-encoded TEXT column into a validated `string[]`. */
export function parseStringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return z.array(z.string()).parse(parsed);
}

/** Serialize a `string[]` for storage in a TEXT column. */
export function serializeStringArray(values: readonly string[]): string {
  return JSON.stringify(values);
}

/** A single provenance entry: which field came from which source. */
export interface ProvenanceEntry {
  field: string;
  source: string;
}

const provenanceSchema = z.array(z.object({ field: z.string(), source: z.string() }));

const reportedOutcomeDbSchema = z
  .object({
    source: z.enum(['agent', 'ci', 'review', 'human']),
    acceptance: z.enum(['accepted', 'rejected', 'not_checked']).default('not_checked'),
    integration: z.enum(['passed', 'failed', 'not_checked']).default('not_checked'),
    human_intervention_ms: z.number().int().min(0).max(604_800_000).optional(),
    rework_ms: z.number().int().min(0).max(604_800_000).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.acceptance !== 'not_checked' ||
      value.integration !== 'not_checked' ||
      value.human_intervention_ms !== undefined ||
      value.rework_ms !== undefined,
    { error: 'reported_outcome must contain at least one measured result' },
  );
export type ReportedOutcomeRecord = z.infer<typeof reportedOutcomeDbSchema>;

function parseReportedOutcome(value: string | null): ReportedOutcomeRecord | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  return reportedOutcomeDbSchema.parse(parsed);
}

/** Parse a JSON-encoded TEXT column into validated provenance entries. */
export function parseProvenance(json: string): ProvenanceEntry[] {
  const parsed: unknown = JSON.parse(json);
  return provenanceSchema.parse(parsed);
}

/** Serialize provenance entries for storage in a TEXT column. */
export function serializeProvenance(entries: readonly ProvenanceEntry[]): string {
  return JSON.stringify(entries);
}

// --- tasks -----------------------------------------------------------------

export interface TaskRecord {
  taskId: string;
  title: string;
  owner: string | null;
  agent: string | null;
  branch: string | null;
  worktree: string | null;
  expectedFiles: string[];
  modules: string[];
  domains: string[];
  riskTags: string[];
  notes: string | null;
  status: TaskStatus;
  /** The parent task this is a subtask of, or null for a top-level task. */
  parentTaskId: string | null;
  /** The agent instance identity that claimed this, or null.
   * Distinct from `agent` (the kind string): used to check the claimant's
   * liveness for stale-claim detection. */
  agentId: string | null;
  /** Monotonic compare-and-swap version for lifecycle transitions. */
  version: number;
  /** Agent offered this task but not yet the active owner. */
  assignedAgentId: string | null;
  /** Optional assignment/ownership lease deadline. */
  leaseExpiresAt: string | null;
  createdAt: string;
  /** Latest successful, meaningful task write; independent of agent heartbeat. */
  updatedAt: string;
}

const taskDbRowSchema = z.object({
  task_id: z.string(),
  title: z.string(),
  owner: z.string().nullable(),
  agent: z.string().nullable(),
  branch: z.string().nullable(),
  worktree: z.string().nullable(),
  expected_files: z.string(),
  modules: z.string(),
  domains: z.string(),
  risk_tags: z.string(),
  notes: z.string().nullable(),
  status: taskStatusSchema,
  parent_task_id: z.string().nullable(),
  agent_id: z.string().nullable(),
  version: z.number().int().positive(),
  assigned_agent_id: z.string().nullable(),
  lease_expires_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export function parseTaskRow(raw: unknown): TaskRecord {
  const row = taskDbRowSchema.parse(raw);
  return {
    taskId: row.task_id,
    title: row.title,
    owner: row.owner,
    agent: row.agent,
    branch: row.branch,
    worktree: row.worktree,
    expectedFiles: parseStringArray(row.expected_files),
    modules: parseStringArray(row.modules),
    domains: parseStringArray(row.domains),
    riskTags: parseStringArray(row.risk_tags),
    notes: row.notes,
    status: row.status,
    parentTaskId: row.parent_task_id,
    agentId: row.agent_id,
    version: row.version,
    assignedAgentId: row.assigned_agent_id,
    leaseExpiresAt: row.lease_expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// --- task updates -----------------------------------------------------------

export const taskUpdateKindValues = [
  'intent',
  'progress',
  'assumption',
  'decision',
  'question',
  'answer',
  'blocker',
  'finding',
] as const;
export type TaskUpdateKind = (typeof taskUpdateKindValues)[number];
const taskUpdateKindSchema = z.enum(taskUpdateKindValues);

export interface TaskUpdateRecord {
  id: number;
  taskId: string;
  kind: TaskUpdateKind;
  content: string;
  agent: string | null;
  createdAt: string;
  supersededBy: number | null;
  supersedeReason: string | null;
  supersededAt: string | null;
}

const taskUpdateDbRowSchema = z.object({
  id: z.number().int(),
  task_id: z.string(),
  kind: taskUpdateKindSchema,
  content: z.string(),
  agent: z.string().nullable(),
  created_at: z.string(),
  superseded_by: z.number().int().nullable(),
  supersede_reason: z.string().nullable(),
  superseded_at: z.string().nullable(),
});

export function parseTaskUpdateRow(raw: unknown): TaskUpdateRecord {
  const row = taskUpdateDbRowSchema.parse(raw);
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    content: row.content,
    agent: row.agent,
    createdAt: row.created_at,
    supersededBy: row.superseded_by,
    supersedeReason: row.supersede_reason,
    supersededAt: row.superseded_at,
  };
}

// --- handoffs --------------------------------------------------------------

export interface HandoffRecord {
  id: number;
  taskId: string;
  status: string;
  changedFiles: string[];
  whatChanged: string;
  testsRun: string[];
  knownRisks: string[];
  assumptions: string[];
  decisions: string[];
  guardrailsChecked: string[];
  needsReviewFrom: string[];
  nextSteps: string[];
  fromAgentId: string | null;
  toAgentId: string | null;
  deliveryStatus: HandoffDeliveryStatus;
  expiresAt: string | null;
  resolvedAt: string | null;
  taskVersion: number | null;
  resolutionReason: string | null;
  reportedOutcome: ReportedOutcomeRecord | null;
  createdAt: string;
}

export const handoffDeliveryStatusValues = [
  'recorded',
  'pending',
  'accepted',
  'declined',
  'expired',
] as const;
export type HandoffDeliveryStatus = (typeof handoffDeliveryStatusValues)[number];
const handoffDeliveryStatusSchema = z.enum(handoffDeliveryStatusValues);

const handoffDbRowSchema = z.object({
  id: z.number().int(),
  task_id: z.string(),
  status: z.string(),
  changed_files: z.string(),
  what_changed: z.string(),
  tests_run: z.string(),
  known_risks: z.string(),
  assumptions: z.string(),
  decisions: z.string(),
  guardrails_checked: z.string(),
  needs_review_from: z.string(),
  next_steps: z.string(),
  from_agent_id: z.string().nullable(),
  to_agent_id: z.string().nullable(),
  delivery_status: handoffDeliveryStatusSchema,
  expires_at: z.string().nullable(),
  resolved_at: z.string().nullable(),
  task_version: z.number().int().nullable(),
  resolution_reason: z.string().nullable(),
  reported_outcome: z.string().nullable(),
  created_at: z.string(),
});

export function parseHandoffRow(raw: unknown): HandoffRecord {
  const row = handoffDbRowSchema.parse(raw);
  return {
    id: row.id,
    taskId: row.task_id,
    status: row.status,
    changedFiles: parseStringArray(row.changed_files),
    whatChanged: row.what_changed,
    testsRun: parseStringArray(row.tests_run),
    knownRisks: parseStringArray(row.known_risks),
    assumptions: parseStringArray(row.assumptions),
    decisions: parseStringArray(row.decisions),
    guardrailsChecked: parseStringArray(row.guardrails_checked),
    needsReviewFrom: parseStringArray(row.needs_review_from),
    nextSteps: parseStringArray(row.next_steps),
    fromAgentId: row.from_agent_id,
    toAgentId: row.to_agent_id,
    deliveryStatus: row.delivery_status,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
    taskVersion: row.task_version,
    resolutionReason: row.resolution_reason,
    reportedOutcome: parseReportedOutcome(row.reported_outcome),
    createdAt: row.created_at,
  };
}

// --- ownership events -------------------------------------------------------

export interface OwnershipEventRecord {
  id: number;
  taskId: string;
  transition: string;
  actorAgentId: string;
  fromAgentId: string | null;
  toAgentId: string | null;
  fromStatus: TaskStatus;
  toStatus: TaskStatus;
  fromVersion: number;
  toVersion: number;
  reason: string | null;
  createdAt: string;
}

const ownershipEventDbRowSchema = z.object({
  id: z.number().int(),
  task_id: z.string(),
  transition: z.string(),
  actor_agent_id: z.string(),
  from_agent_id: z.string().nullable(),
  to_agent_id: z.string().nullable(),
  from_status: taskStatusSchema,
  to_status: taskStatusSchema,
  from_version: z.number().int().positive(),
  to_version: z.number().int().positive(),
  reason: z.string().nullable(),
  created_at: z.string(),
});

export function parseOwnershipEventRow(raw: unknown): OwnershipEventRecord {
  const row = ownershipEventDbRowSchema.parse(raw);
  return {
    id: row.id,
    taskId: row.task_id,
    transition: row.transition,
    actorAgentId: row.actor_agent_id,
    fromAgentId: row.from_agent_id,
    toAgentId: row.to_agent_id,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    fromVersion: row.from_version,
    toVersion: row.to_version,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

// --- reviews ---------------------------------------------------------------

export interface ReviewRecord {
  id: number;
  taskId: string;
  planSummary: string;
  testsRun: string[];
  diffSize: string | null;
  guardrailsChecked: string[];
  assumptions: string[];
  openQuestions: string[];
  provenance: ProvenanceEntry[];
  createdAt: string;
}

const reviewDbRowSchema = z.object({
  id: z.number().int(),
  task_id: z.string(),
  plan_summary: z.string(),
  tests_run: z.string(),
  diff_size: z.string().nullable(),
  guardrails_checked: z.string(),
  assumptions: z.string(),
  open_questions: z.string(),
  provenance: z.string(),
  created_at: z.string(),
});

export function parseReviewRow(raw: unknown): ReviewRecord {
  const row = reviewDbRowSchema.parse(raw);
  return {
    id: row.id,
    taskId: row.task_id,
    planSummary: row.plan_summary,
    testsRun: parseStringArray(row.tests_run),
    diffSize: row.diff_size,
    guardrailsChecked: parseStringArray(row.guardrails_checked),
    assumptions: parseStringArray(row.assumptions),
    openQuestions: parseStringArray(row.open_questions),
    provenance: parseProvenance(row.provenance),
    createdAt: row.created_at,
  };
}

// --- events ----------------------------------------------------------------

export interface EventRecord {
  id: number;
  taskId: string | null;
  /**
   * The tool the row names, exactly as stored.
   *
   * Wider than `ToolName`: the TEXT column is shared by every version of
   * Concord pointed at the same store, so a row may name a tool this build does
   * not know. The reader reports the name instead of rejecting the row - one
   * foreign name must never fail a read for every event behind it.
   */
  tool: string;
  /**
   * The outcome the row records, exactly as stored.
   *
   * Wider than `EventStatus` for the same reason as `tool`: a status this build
   * does not know is reported, not rejected.
   */
  status: string;
  detail: string | null;
  createdAt: string;
}

const eventDbRowSchema = z.object({
  id: z.number().int(),
  task_id: z.string().nullable(),
  // Shape strict, vocabulary open: a non-string is a broken row; any string,
  // however empty or foreign, is reported as stored.
  tool: z.string(),
  status: z.string(),
  detail: z.string().nullable(),
  created_at: z.string(),
});

export function parseEventRow(raw: unknown): EventRecord {
  const row = eventDbRowSchema.parse(raw);
  return {
    id: row.id,
    taskId: row.task_id,
    tool: row.tool,
    status: row.status,
    detail: row.detail,
    createdAt: row.created_at,
  };
}

// --- agents ----------------------------------------------------------------

/** Status an agent reports about its own work. Liveness (live/idle/away/archived) is
 * derived separately from `last_seen` in `domain/presence.ts`. */
export const agentStatusValues = ['active', 'blocked', 'waiting_review', 'done'] as const;
export type AgentStatus = (typeof agentStatusValues)[number];
const agentStatusSchema = z.enum(agentStatusValues);

/** Set only by an explicit status transition; tool activity never changes it. */
export const agentExecutionValues = ['executing', 'not_executing'] as const;
export type AgentExecutionStatus = (typeof agentExecutionValues)[number];
const agentExecutionSchema = z.enum(agentExecutionValues);

/** A registered agent instance. `agentId` is a distinct per-session identity
 * (e.g. `claude-code:7p8v`), unlike the `agent` *kind* string on a task. */
export interface AgentRecord {
  agentId: string;
  kind: string;
  owner: string | null;
  model: string | null;
  pid: number | null;
  cwd: string | null;
  worktree: string | null;
  branch: string | null;
  summary: string | null;
  status: AgentStatus;
  executionStatus: AgentExecutionStatus;
  firstSeen: string;
  lastSeen: string;
  heartbeatAt: string;
  activityAt: string | null;
  summaryUpdatedAt: string | null;
  parentAgentId: string | null;
}

const agentDbRowSchema = z.object({
  agent_id: z.string(),
  kind: z.string(),
  owner: z.string().nullable(),
  model: z.string().nullable(),
  pid: z.number().int().nullable(),
  cwd: z.string().nullable(),
  worktree: z.string().nullable(),
  branch: z.string().nullable(),
  summary: z.string().nullable(),
  status: agentStatusSchema,
  execution_status: agentExecutionSchema,
  first_seen: z.string(),
  last_seen: z.string(),
  heartbeat_at: z.string().nullable(),
  activity_at: z.string().nullable(),
  summary_updated_at: z.string().nullable(),
  parent_agent_id: z.string().nullable(),
});

export function parseAgentRow(raw: unknown): AgentRecord {
  const row = agentDbRowSchema.parse(raw);
  return {
    agentId: row.agent_id,
    kind: row.kind,
    owner: row.owner,
    model: row.model,
    pid: row.pid,
    cwd: row.cwd,
    worktree: row.worktree,
    branch: row.branch,
    summary: row.summary,
    status: row.status,
    executionStatus: row.execution_status,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    heartbeatAt: row.heartbeat_at ?? row.last_seen,
    activityAt: row.activity_at,
    summaryUpdatedAt: row.summary_updated_at,
    parentAgentId: row.parent_agent_id,
  };
}

// --- agent communication ---------------------------------------------------

export const agentEndpointStatusValues = ['connected', 'disconnected'] as const;
export type AgentEndpointStatus = (typeof agentEndpointStatusValues)[number];
const agentEndpointStatusSchema = z.enum(agentEndpointStatusValues);

export interface AgentEndpointRecord {
  endpointId: string;
  agentId: string;
  provider: string;
  transport: string;
  capabilities: string[];
  address: string;
  credentialHash: string;
  status: AgentEndpointStatus;
  lastSeen: string;
  expiresAt: string | null;
  receiverExpiresAt: string | null;
  /** The monitor instance heartbeating the receiver lease; null when unowned. */
  receiverOwner: string | null;
  /** When the session was first asked to start its monitor; null when never. */
  monitorNudgedAt: string | null;
  /** When the session last stopped to wait on its user; null once it moved on. */
  awaitingUserSince: string | null;
  createdAt: string;
  updatedAt: string;
}

const agentEndpointDbRowSchema = z.object({
  endpoint_id: z.string(),
  agent_id: z.string(),
  provider: z.string(),
  transport: z.string(),
  capabilities: z.string(),
  address: z.string(),
  credential_hash: z.string(),
  status: agentEndpointStatusSchema,
  last_seen: z.string(),
  expires_at: z.string().nullable(),
  receiver_expires_at: z.string().nullable(),
  receiver_owner: z.string().nullable(),
  monitor_nudged_at: z.string().nullable(),
  awaiting_user_since: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export function parseAgentEndpointRow(raw: unknown): AgentEndpointRecord {
  const row = agentEndpointDbRowSchema.parse(raw);
  return {
    endpointId: row.endpoint_id,
    agentId: row.agent_id,
    provider: row.provider,
    transport: row.transport,
    capabilities: parseStringArray(row.capabilities),
    address: row.address,
    credentialHash: row.credential_hash,
    status: row.status,
    lastSeen: row.last_seen,
    expiresAt: row.expires_at,
    receiverExpiresAt: row.receiver_expires_at,
    receiverOwner: row.receiver_owner,
    monitorNudgedAt: row.monitor_nudged_at,
    awaitingUserSince: row.awaiting_user_since,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export * from './message-rows.js';
