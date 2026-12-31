#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawnCommandSync } from '../../spawn-command.mjs';

function readPayload() {
  const input = readFileSync(0, 'utf8').trim();
  return input === '' ? {} : JSON.parse(input);
}

function projectRoot(payload) {
  const configured = process.env.CURSOR_PROJECT_DIR?.trim();
  if (configured) return configured;
  if (Array.isArray(payload.workspace_roots) && typeof payload.workspace_roots[0] === 'string') {
    return payload.workspace_roots[0];
  }
  return process.cwd();
}

function sessionId(payload) {
  if (typeof payload.session_id === 'string' && payload.session_id !== '')
    return payload.session_id;
  if (typeof payload.conversation_id === 'string' && payload.conversation_id !== '') {
    return payload.conversation_id;
  }
  return undefined;
}

function agentIdFor(session) {
  return `cursor:${createHash('sha256').update(session).digest('hex').slice(0, 8)}`;
}

function concordExecutable() {
  return process.env.CONCORD_EXECUTABLE?.trim() || 'concord';
}

function runConcord(root, args, output = false, input = undefined) {
  const result = spawnCommandSync(concordExecutable(), args, {
    cwd: root,
    env: process.env,
    encoding: 'utf8',
    timeout: 12_000,
    windowsHide: true,
    ...(input === undefined ? {} : { input }),
    stdio: [
      input === undefined ? 'ignore' : 'pipe',
      ...(output ? ['pipe', 'pipe'] : ['ignore', 'ignore']),
    ],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `concord exited with status ${String(result.status)}`);
  }
  return result.stdout ?? '';
}

/** Whether `concord inbox status` finds a Concord workspace, local or cloud, from `root`. */
function inboxStatus(root) {
  try {
    runConcord(root, ['inbox', 'status']);
    return true;
  } catch {
    return false;
  }
}

/**
 * The workspace id and, for a repository in the machine-wide store, the
 * instructions it has no rule file for. When `agentId` is given, also whether
 * that agent has a live receiver. Undefined from a CLI too old to say.
 */
function workspaceStatus(root, agentId = undefined) {
  const args = ['inbox', 'status', '--json'];
  if (agentId !== undefined) args.push('--agent', agentId);
  try {
    return JSON.parse(runConcord(root, args, true));
  } catch {
    if (agentId === undefined) return undefined;
    try {
      return JSON.parse(runConcord(root, ['inbox', 'status', '--json'], true));
    } catch {
      return undefined;
    }
  }
}

function sessionContext(agentId, status) {
  // A user-level Cursor server may run far from this folder; the id routes it.
  const workspace =
    typeof status?.workspace_id === 'string'
      ? ` Pass workspace_id "${status.workspace_id}" to Concord tools so they act on this ` +
        `folder.`
      : '';
  const instructions = typeof status?.instructions === 'string' ? `\n\n${status.instructions}` : '';
  return (
    `Concord: this Cursor session is agent ${agentId}.${workspace} Before editing files, call start_work with your task and expected files (load the tool first if your client defers it). ` +
    `Start exactly one Cursor background Shell task with: ` +
    `concord inbox watch --agent ${agentId} --provider cursor --once. Leave it active when the turn ends so ` +
    `peer messages can reach you. When it completes, answer the emitted ` +
    `peer message, then immediately start a fresh monitor.${instructions}`
  );
}

/**
 * Immediate-action form of the monitor instruction, for injection points that
 * fire right before the model acts. Same agent id derivation as session-start,
 * so a session never sees two different ids.
 */
function monitorInstruction(agentId, status) {
  const workspace =
    typeof status?.workspace_id === 'string'
      ? ` Pass workspace_id "${status.workspace_id}" to Concord tools so they act on this folder.`
      : '';
  return (
    `Concord: this Cursor session is agent ${agentId}.${workspace} Start exactly one Cursor ` +
    `background Shell task now with: concord inbox watch --agent ${agentId} --provider cursor --once. ` +
    `Leave it running when the turn ends; when it completes, answer the peer message and ` +
    `immediately start a fresh monitor.`
  );
}

const REINJECT_AFTER_MS = 15 * 60 * 1000;

/**
 * Once-per-session injection marker, tracked separately per injection layer:
 * beforeSubmitPrompt's additional_context is undocumented and may be dropped
 * by the host, so it must never suppress the documented postToolUse fallback.
 * The worst case of independent layers is one repeated instruction in a
 * session, which the monitor command tolerates. Re-injection is allowed only
 * after REINJECT_AFTER_MS, the recovery path for a monitor that died
 * mid-session. State lives under .concord when it exists (setup makes it
 * self-ignoring) or in per-workspace temp state otherwise, never dirtying
 * the checkout.
 */
function injectionMarkerDir(root) {
  // Never dirty a clean checkout: .concord/ self-ignores when setup ran, so
  // use it only when it already exists; otherwise fall back to temp state
  // keyed by the workspace path. Temp eviction only means a harmless
  // re-injection.
  if (existsSync(join(root, '.concord'))) return join(root, '.concord', 'hook-state');
  const key = createHash('sha256').update(root).digest('hex').slice(0, 12);
  return join(tmpdir(), 'concord-hook-state', key);
}

function injectionMarkerPath(root, agentId, layer) {
  return join(
    injectionMarkerDir(root),
    `${agentId.replace(':', '-')}-monitor-injected-${layer}.json`,
  );
}

function shouldInject(root, agentId, layer) {
  try {
    const marker = JSON.parse(readFileSync(injectionMarkerPath(root, agentId, layer), 'utf8'));
    return Date.now() - Number(marker.injectedAt ?? 0) >= REINJECT_AFTER_MS;
  } catch {
    return true;
  }
}

function markInjected(root, agentId, layer) {
  try {
    const path = injectionMarkerPath(root, agentId, layer);
    mkdirSync(injectionMarkerDir(root), { recursive: true });
    writeFileSync(path, JSON.stringify({ injectedAt: Date.now() }), 'utf8');
  } catch {
    // A marker that cannot be written only means the next event injects again;
    // never let bookkeeping break the hook.
  }
}

function register(root, agentId) {
  runConcord(root, ['inbox', 'register', '--agent', agentId, '--provider', 'cursor']);
}

function renderMessages(messages) {
  return messages
    .map((message) => {
      const task = typeof message.taskId === 'string' ? ` task=${message.taskId}` : '';
      const ask = message.expectsReply === false ? ' no-reply-needed' : '';
      return `[concord from ${String(message.senderAgentId)} id=${String(message.messageId)}${task}${ask}]\n${String(message.content)}`;
    })
    .join('\n\n');
}

function writeResult(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function main() {
  const mode = process.argv[2];
  const payload = readPayload();
  // Cursor documents conversation_id and camel-case lifecycle event names.
  // Reject Codex's imported lifecycle hooks without requiring optional Cursor
  // markers that older editor or cursor-agent versions may omit.
  if (
    [
      'SessionStart',
      'Stop',
      'SessionEnd',
      'PostToolUse',
      'UserPromptSubmit',
      'PreToolUse',
    ].includes(payload.hook_event_name)
  ) {
    writeResult({});
    return;
  }
  const root = projectRoot(payload);
  const session = sessionId(payload);
  if (!session) {
    writeResult({});
    return;
  }
  const agentId = agentIdFor(session);
  const injectsMonitor = mode === 'before-submit' || mode === 'post-tool-use';

  // Dedupe before the workspace check, which may start the CLI. A fresh
  // marker is local state only: a tool call in a global-mode repository must
  // not spawn `concord inbox status` on every event.
  if (injectsMonitor && !shouldInject(root, agentId, mode)) {
    writeResult(mode === 'before-submit' ? { continue: true } : {});
    return;
  }

  // A local workspace, or a repository linked to Concord Cloud. The database
  // check is the quick path; otherwise the CLI decides, finding the repository
  // root and a worktree's primary checkout as every other command does.
  let status;
  if (injectsMonitor) {
    // One CLI call answers whether this is a Concord workspace and whether
    // this session already has an active receiver.
    status = workspaceStatus(root, agentId);
    if (status === undefined && !existsSync(join(root, '.concord', 'concord.db'))) {
      writeResult({});
      return;
    }
  } else if (!existsSync(join(root, '.concord', 'concord.db')) && !inboxStatus(root)) {
    writeResult({});
    return;
  }

  if (mode === 'session-start') {
    register(root, agentId);
    writeResult({
      env: { CONCORD_AGENT_ID: agentId },
      additional_context: sessionContext(agentId, workspaceStatus(root)),
    });
    return;
  }

  if (mode === 'session-end') {
    writeResult({});
    return;
  }

  if (mode === 'stop') {
    register(root, agentId);
    // The payload goes along so the drain can record which session took the
    // messages and read evidence from the session transcript.
    const output = runConcord(
      root,
      [
        'inbox',
        'drain',
        '--agent',
        agentId,
        '--provider',
        'cursor',
        '--payload-stdin',
        '--format',
        'json',
      ],
      true,
      JSON.stringify(payload),
    );
    const parsed = JSON.parse(output || '[]');
    if (!Array.isArray(parsed) || parsed.length === 0) {
      writeResult({});
      return;
    }
    writeResult({ followup_message: renderMessages(parsed) });
    return;
  }

  if (injectsMonitor) {
    // The race this fixes: in the Agents Window surface the first prompt is
    // submitted before the sessionStart merge completes, so the sessionStart
    // additional_context never reaches the first turn. Re-injecting the same
    // instruction here puts it ahead of the model's first action either way.
    // Everything is fail-open: a broken hook must never block a user prompt.
    try {
      if (status?.receiver_active === true) {
        // A healthy monitor owns the receiver. Refresh the marker so tool
        // calls stay local-only; the next recovery window rechecks the lease.
        markInjected(root, agentId, mode);
        writeResult(mode === 'before-submit' ? { continue: true } : {});
        return;
      }
      const context = monitorInstruction(agentId, status);
      markInjected(root, agentId, mode);
      writeResult(
        mode === 'before-submit'
          ? { continue: true, additional_context: context }
          : { additional_context: context },
      );
    } catch {
      writeResult(mode === 'before-submit' ? { continue: true } : {});
    }
    return;
  }

  throw new Error(`Unknown Cursor hook mode: ${String(mode)}`);
}

await main();
