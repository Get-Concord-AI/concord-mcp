import { z } from 'zod';

import type { ConcordDatabase } from '../connection.js';
import { LOCAL_PROJECT } from '../project-scope-migration.js';
import { parseTaskRow, serializeStringArray, type TaskRecord, type TaskStatus } from '../rows.js';

/** Input for creating a task claim. Optional string fields are explicit `null`. */
export interface NewTask {
  taskId: string;
  title: string;
  owner: string | null;
  agent: string | null;
  branch: string | null;
  worktree: string | null;
  expectedFiles: readonly string[];
  modules: readonly string[];
  domains: readonly string[];
  riskTags: readonly string[];
  notes: string | null;
  parentTaskId: string | null;
  agentId: string | null;
  status?: TaskStatus;
  assignedAgentId?: string | null;
  leaseExpiresAt?: string | null;
}

/** The declared surface of a claim, updated when an agent re-claims with an
 * expanded scope. */
export interface TaskScope {
  expectedFiles: readonly string[];
  modules: readonly string[];
  domains: readonly string[];
  riskTags: readonly string[];
}

export interface TaskRepository {
  create(task: NewTask): TaskRecord;
  get(taskId: string): TaskRecord | undefined;
  list(): TaskRecord[];
  listByStatuses(statuses: readonly TaskStatus[]): TaskRecord[];
  touchActivity(taskId: string): TaskRecord | undefined;
  updateStatus(taskId: string, status: TaskStatus): TaskRecord | undefined;
  updateScope(taskId: string, scope: TaskScope): TaskRecord | undefined;
  setParentTaskId(taskId: string, parentTaskId: string): TaskRecord | undefined;
  transition(input: TaskTransition): TaskRecord | undefined;
}

export interface TaskTransition {
  taskId: string;
  expectedVersion: number;
  status: TaskStatus;
  agentId: string | null;
  assignedAgentId: string | null;
  leaseExpiresAt: string | null;
}

const rawListSchema = z.array(z.unknown());

/** Tasks of one project: every read and write is confined to `project`. */
export function createTaskRepository(
  db: ConcordDatabase,
  project: string = LOCAL_PROJECT,
): TaskRepository {
  const insertStmt = db.prepare(`
    INSERT INTO tasks (
      project, task_id, title, owner, agent, branch, worktree,
      expected_files, modules, domains, risk_tags, notes, status,
      parent_task_id, agent_id, version, assigned_agent_id, lease_expires_at,
      created_at, updated_at
    ) VALUES (
      @project, @task_id, @title, @owner, @agent, @branch, @worktree,
      @expected_files, @modules, @domains, @risk_tags, @notes, @status,
      @parent_task_id, @agent_id, @version, @assigned_agent_id, @lease_expires_at,
      @created_at, @updated_at
    )
  `);
  const getStmt = db.prepare('SELECT * FROM tasks WHERE project = ? AND task_id = ?');
  const listStmt = db.prepare(
    'SELECT * FROM tasks WHERE project = ? ORDER BY created_at ASC, task_id ASC',
  );
  const touchActivityStmt = db.prepare(
    'UPDATE tasks SET updated_at = @updated_at WHERE project = @project AND task_id = @task_id',
  );
  const updateStatusStmt = db.prepare(
    `UPDATE tasks
     SET status = @status, version = version + 1, updated_at = @updated_at
     WHERE project = @project AND task_id = @task_id`,
  );
  const updateScopeStmt = db.prepare(
    `UPDATE tasks SET expected_files = @expected_files, modules = @modules,
       domains = @domains, risk_tags = @risk_tags,
       version = version + 1, updated_at = @updated_at
     WHERE project = @project AND task_id = @task_id`,
  );
  const setParentTaskIdStmt = db.prepare(
    `UPDATE tasks SET parent_task_id = @parent_task_id,
       version = version + 1, updated_at = @updated_at
     WHERE project = @project AND task_id = @task_id AND parent_task_id IS NULL`,
  );
  const transitionStmt = db.prepare(
    `UPDATE tasks
     SET status = @status,
         agent_id = @agent_id,
         assigned_agent_id = @assigned_agent_id,
         lease_expires_at = @lease_expires_at,
         version = version + 1,
         updated_at = @updated_at
     WHERE project = @project AND task_id = @task_id AND version = @expected_version`,
  );

  function get(taskId: string): TaskRecord | undefined {
    const raw: unknown = getStmt.get(project, taskId);
    if (raw === undefined) {
      return undefined;
    }
    return parseTaskRow(raw);
  }

  return {
    create(task) {
      const now = new Date().toISOString();
      insertStmt.run({
        project,
        task_id: task.taskId,
        title: task.title,
        owner: task.owner,
        agent: task.agent,
        branch: task.branch,
        worktree: task.worktree,
        expected_files: serializeStringArray(task.expectedFiles),
        modules: serializeStringArray(task.modules),
        domains: serializeStringArray(task.domains),
        risk_tags: serializeStringArray(task.riskTags),
        notes: task.notes,
        status: task.status ?? 'active',
        parent_task_id: task.parentTaskId,
        agent_id: task.agentId,
        version: 1,
        assigned_agent_id: task.assignedAgentId ?? null,
        lease_expires_at: task.leaseExpiresAt ?? null,
        created_at: now,
        updated_at: now,
      });
      const created = get(task.taskId);
      if (created === undefined) {
        throw new Error(`Task ${task.taskId} could not be read back after insert`);
      }
      return created;
    },
    get,
    list() {
      const raw: unknown = listStmt.all(project);
      return rawListSchema.parse(raw).map(parseTaskRow);
    },
    listByStatuses(statuses) {
      if (statuses.length === 0) return [];
      const placeholders = statuses.map(() => '?').join(', ');
      const raw: unknown = db
        .prepare(
          `SELECT * FROM tasks WHERE project = ? AND status IN (${placeholders})
           ORDER BY created_at ASC, task_id ASC`,
        )
        .all(project, ...statuses);
      return rawListSchema.parse(raw).map(parseTaskRow);
    },
    touchActivity(taskId) {
      touchActivityStmt.run({ project, task_id: taskId, updated_at: new Date().toISOString() });
      return get(taskId);
    },
    updateStatus(taskId, status) {
      updateStatusStmt.run({
        project,
        task_id: taskId,
        status,
        updated_at: new Date().toISOString(),
      });
      return get(taskId);
    },
    updateScope(taskId, scope) {
      updateScopeStmt.run({
        project,
        task_id: taskId,
        expected_files: serializeStringArray(scope.expectedFiles),
        modules: serializeStringArray(scope.modules),
        domains: serializeStringArray(scope.domains),
        risk_tags: serializeStringArray(scope.riskTags),
        updated_at: new Date().toISOString(),
      });
      return get(taskId);
    },
    setParentTaskId(taskId, parentTaskId) {
      setParentTaskIdStmt.run({
        project,
        task_id: taskId,
        parent_task_id: parentTaskId,
        updated_at: new Date().toISOString(),
      });
      return get(taskId);
    },
    transition(input) {
      const info = transitionStmt.run({
        project,
        task_id: input.taskId,
        expected_version: input.expectedVersion,
        status: input.status,
        agent_id: input.agentId,
        assigned_agent_id: input.assignedAgentId,
        lease_expires_at: input.leaseExpiresAt,
        updated_at: new Date().toISOString(),
      });
      return info.changes === 0 ? undefined : get(input.taskId);
    },
  };
}
