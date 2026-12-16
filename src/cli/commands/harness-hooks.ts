import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { presentRoster } from '../../artifacts/roster.js';
import type { CloudRuntime } from '../../cloud/runtime.js';
import type { Repositories } from '../../db/index.js';
import { resolveIdentity, resolveSessionId, type AgentIdentity } from '../../domain/identity.js';
import {
  renderHookPayload,
  renderInboxBody,
  toDeliverable,
  type DeliverableMessage,
} from '../../domain/pull-inbox.js';
import { ensureAgentRegistered } from '../../tools/register-agent.js';
import { cloudRoster } from './cloud-hooks.js';
import { cloudAccess, drainFromCloud, HOOK_TIMEOUT_MS, registerInCloud } from './cloud-inbox.js';
import { drainInbox, registerPullEndpoint } from './inbox.js';
import {
  sessionStartMessage,
  type ExplicitSessionIdentity,
  type RosterLine,
} from './session-start-message.js';

/**
 * The lifecycle-hook flow every hook-stdin harness shares: resolve identity
 * from the payload, register presence, drain the pull inbox on prompt submit,
 * and disconnect the endpoint at session end. What differs per harness is its
 * kind, its event names, the identity wording its SessionStart context needs,
 * and where its repository root comes from.
 */
export interface HarnessHookSpec {
  /** Client kind used for identity resolution and endpoint registration. */
  readonly kind: string;
  /** Identity wording for the SessionStart context. */
  readonly sessionIdentity: ExplicitSessionIdentity;
  /** Repository root for one hook invocation. */
  readonly repoRoot: (env: NodeJS.ProcessEnv, rawJson: string) => string;
  /**
   * When the harness drops SessionStart's additionalContext, deliver the
   * identity briefing on the session's first UserPromptSubmit (Junie) or, when
   * no prompt hook carries context, its first post-tool-use (Crush). Delivery
   * is marked per session id (or the agent id when the payload names none) in
   * the machine temp dir, so a resumed session is not briefed twice and
   * `/clear` (a new session id) is.
   */
  readonly briefOn?: BriefingPoint;
  /**
   * Pin the repository root against inherited env overrides. `repoRoot` comes
   * from the hook payload, but `resolveRepoRoot` prefers `CONCORD_REPO_ROOT`,
   * `DEVIN_PROJECT_DIR` and `CLAUDE_PROJECT_DIR` over the cwd argument, so a
   * harness launched from a shell carrying one of those would register in the
   * wrong workspace. When true, `run()` passes the payload's root as
   * `CONCORD_REPO_ROOT` to the access lookup and `openContext`. Opt-in so
   * Devin keeps resolving through `DEVIN_PROJECT_DIR`.
   */
  readonly pinRepoRoot?: boolean;
  /**
   * Also drain the inbox through `<kind>-post-tool-use` and `<kind>-stop`.
   * Harnesses with these events can receive messages mid-turn as hook context
   * and once more before the turn ends; they still cannot wake an idle session
   * because no lifecycle hook fires while the agent is idle.
   */
  readonly busyTurnEvents?: boolean;
  /**
   * Also handle `<kind>-post-tool-use-failure`, whose output the harness may
   * drop (Crush discards it when a cancelled call returns a Go error). It
   * shows the briefing and the waiting messages without consuming them, so
   * the next successful tool result carries them again. Only the local inbox
   * can be read without claiming; a cloud workspace shows the briefing alone.
   */
  readonly toolFailureEvent?: boolean;
}

/** Where a harness that drops SessionStart context gets its identity briefing. */
export type BriefingPoint = 'first-prompt' | 'first-tool-use';

export interface HarnessHooks {
  /** Whether `event` is one of this harness's lifecycle events. */
  isEvent(event: string): boolean;
  sessionStartOutput(agentId: string, others: readonly RosterLine[]): string;
  promptSubmitOutput(messages: readonly DeliverableMessage[]): string;
  endSession(repos: Repositories, agentId: string): void;
  handleLocalHook(
    repos: Repositories,
    identity: AgentIdentity,
    repoRoot: string,
    event: string,
    env?: NodeJS.ProcessEnv,
    sessionId?: string,
  ): string;
  handleCloudHook(
    runtime: CloudRuntime,
    identity: AgentIdentity,
    cwd: string,
    event: string,
    env?: NodeJS.ProcessEnv,
    sessionId?: string,
  ): Promise<string>;
  run(event: string, rawJson: string, env?: NodeJS.ProcessEnv): Promise<string>;
}

const NO_OUTPUT = JSON.stringify({});

export function createHarnessHooks(spec: HarnessHookSpec): HarnessHooks {
  const events = {
    sessionStart: `${spec.kind}-session-start`,
    promptSubmit: `${spec.kind}-user-prompt-submit`,
    sessionEnd: `${spec.kind}-session-end`,
  } as const;
  const postToolUseEvent = `${spec.kind}-post-tool-use`;
  const stopEvent = `${spec.kind}-stop`;
  const toolFailureEvent =
    spec.busyTurnEvents === true && spec.toolFailureEvent === true
      ? `${spec.kind}-post-tool-use-failure`
      : undefined;
  const eventNames: readonly string[] =
    spec.busyTurnEvents === true
      ? [
          ...Object.values(events),
          postToolUseEvent,
          stopEvent,
          ...(toolFailureEvent === undefined ? [] : [toolFailureEvent]),
        ]
      : Object.values(events);

  function busyTurnOutput(
    channel: 'post-tool-use' | 'stop',
    messages: readonly DeliverableMessage[],
  ): string {
    return messages.length === 0 ? NO_OUTPUT : renderHookPayload(channel, messages);
  }

  function sessionStartOutput(agentId: string, others: readonly RosterLine[]): string {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: sessionStartMessage(agentId, others, spec.sessionIdentity),
      },
    });
  }

  /** These harnesses reject an empty additionalContext forwarded to the model. */
  function promptSubmitOutput(messages: readonly DeliverableMessage[]): string {
    if (messages.length === 0) return NO_OUTPUT;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: renderInboxBody(messages),
      },
    });
  }

  /**
   * Hook context that leads with the session briefing: the same identity text
   * SessionStart would have carried, followed by whatever the inbox drained.
   * Used by harnesses whose SessionStart context never reaches the model (see
   * `briefOn`).
   */
  function briefedOutput(
    hookEventName: 'UserPromptSubmit' | 'PostToolUse',
    agentId: string,
    others: readonly RosterLine[],
    messages: readonly DeliverableMessage[],
  ): string {
    const briefing = sessionStartMessage(agentId, others, spec.sessionIdentity);
    const body = messages.length === 0 ? '' : `\n\n${renderInboxBody(messages)}`;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName,
        additionalContext: `${briefing}${body}`,
      },
    });
  }

  /**
   * Whether this is the session's first briefing point, for harnesses briefing
   * there. The receipt is a marker file in the machine temp dir keyed by the
   * session — the hook payload's session id when it names one, else the agent
   * id (ids carry colons, which Windows filenames forbid, so the key is
   * hashed): an operator-named agent (`CONCORD_AGENT_ID`) still briefs once
   * per conversation, a resumed session keeps its context and is not briefed
   * again, and a new session id — `/clear`, a fresh start — briefs once more.
   */
  function briefingMarker(
    at: BriefingPoint,
    agentId: string,
    env: NodeJS.ProcessEnv,
    sessionId: string | undefined,
  ): string | undefined {
    if (spec.briefOn !== at) return undefined;
    const hash = createHash('sha256')
      .update(sessionId ?? agentId)
      .digest('hex')
      .slice(0, 24);
    const markerDir = env['CONCORD_HOOK_MARKER_DIR'] ?? tmpdir();
    return join(markerDir, `concord-${spec.kind}-briefed-${hash}`);
  }

  /**
   * This call's briefing at `at`: `due` when the harness briefs there and the
   * session has not been briefed; `output` leads the drained context with it,
   * then marks it delivered; `preview` renders the same without marking.
   */
  function briefingFor(
    at: BriefingPoint,
    agentId: string,
    env: NodeJS.ProcessEnv,
    sessionId: string | undefined,
  ): {
    due: boolean;
    output(roster: readonly RosterLine[], drained: readonly DeliverableMessage[]): string;
    preview(roster: readonly RosterLine[], pending: readonly DeliverableMessage[]): string;
  } {
    const marker = briefingMarker(at, agentId, env, sessionId);
    const hookEventName = at === 'first-prompt' ? 'UserPromptSubmit' : 'PostToolUse';
    return {
      due: marker !== undefined && !existsSync(marker),
      preview(roster, pending) {
        return briefedOutput(hookEventName, agentId, roster, pending);
      },
      output(roster, drained) {
        const output = briefedOutput(hookEventName, agentId, roster, drained);
        try {
          if (marker !== undefined) writeFileSync(marker, agentId, { flag: 'wx' });
        } catch {
          // A lost race or an unwritable temp dir only costs the once-only
          // guarantee — the briefing still reaches the model this once.
        }
        return output;
      },
    };
  }

  function localRoster(repos: Repositories, agentId: string): RosterLine[] {
    return presentRoster(repos).filter((peer) => peer.agentId !== agentId);
  }

  function endSession(repos: Repositories, agentId: string): void {
    const endpoint = repos.agentEndpoints.getByAgent(agentId);
    if (endpoint !== undefined) repos.agentEndpoints.disconnect(endpoint.endpointId);
  }

  function handleLocalHook(
    repos: Repositories,
    identity: AgentIdentity,
    repoRoot: string,
    event: string,
    env: NodeJS.ProcessEnv = process.env,
    sessionId?: string,
  ): string {
    switch (event) {
      case events.sessionStart:
        ensureAgentRegistered(repos, identity, repoRoot);
        registerPullEndpoint(repos, identity.agentId, spec.kind);
        return sessionStartOutput(identity.agentId, localRoster(repos, identity.agentId));
      case events.promptSubmit: {
        const drained = drainInbox(repos, identity.agentId, spec.kind);
        const briefing = briefingFor('first-prompt', identity.agentId, env, sessionId);
        return briefing.due
          ? briefing.output(localRoster(repos, identity.agentId), drained)
          : promptSubmitOutput(drained);
      }
      case events.sessionEnd:
        endSession(repos, identity.agentId);
        return NO_OUTPUT;
      default:
        if (spec.busyTurnEvents === true && event === postToolUseEvent) {
          const drained = drainInbox(repos, identity.agentId, spec.kind);
          const briefing = briefingFor('first-tool-use', identity.agentId, env, sessionId);
          return briefing.due
            ? briefing.output(localRoster(repos, identity.agentId), drained)
            : busyTurnOutput('post-tool-use', drained);
        }
        if (spec.busyTurnEvents === true && event === stopEvent) {
          return busyTurnOutput('stop', drainInbox(repos, identity.agentId, spec.kind));
        }
        if (event === toolFailureEvent) {
          // As a claim would see them: one past its expiry is never delivered.
          const now = Date.now();
          const pending = repos.agentMessages
            .listPendingForRecipient(identity.agentId)
            .filter((message) => message.expiresAt === null || Date.parse(message.expiresAt) >= now)
            .map(toDeliverable);
          const briefing = briefingFor('first-tool-use', identity.agentId, env, sessionId);
          return briefing.due
            ? briefing.preview(localRoster(repos, identity.agentId), pending)
            : busyTurnOutput('post-tool-use', pending);
        }
        return NO_OUTPUT;
    }
  }

  /**
   * The cloud has no endpoint disconnect: presence there lapses with
   * `last_seen`, and messages wait for the next session either way, so
   * session end is a no-op.
   */
  async function handleCloudHook(
    runtime: CloudRuntime,
    identity: AgentIdentity,
    cwd: string,
    event: string,
    env: NodeJS.ProcessEnv = process.env,
    sessionId?: string,
  ): Promise<string> {
    switch (event) {
      case events.sessionStart:
        await registerInCloud(runtime, identity.agentId, spec.kind, cwd);
        return sessionStartOutput(identity.agentId, await cloudRoster(runtime, identity.agentId));
      case events.promptSubmit: {
        // Roster first: it is the one piece that can fail, and draining or
        // marking before it would lose the batch and the briefing together.
        const briefing = briefingFor('first-prompt', identity.agentId, env, sessionId);
        const roster = briefing.due ? await cloudRoster(runtime, identity.agentId) : [];
        const drained = await drainFromCloud(runtime, identity.agentId, spec.kind);
        return briefing.due ? briefing.output(roster, drained) : promptSubmitOutput(drained);
      }
      case events.sessionEnd:
        return NO_OUTPUT;
      default:
        if (spec.busyTurnEvents === true && event === postToolUseEvent) {
          const briefing = briefingFor('first-tool-use', identity.agentId, env, sessionId);
          const roster = briefing.due ? await cloudRoster(runtime, identity.agentId) : [];
          const drained = await drainFromCloud(runtime, identity.agentId, spec.kind);
          return briefing.due
            ? briefing.output(roster, drained)
            : busyTurnOutput('post-tool-use', drained);
        }
        if (spec.busyTurnEvents === true && event === stopEvent) {
          return busyTurnOutput('stop', await drainFromCloud(runtime, identity.agentId, spec.kind));
        }
        if (event === toolFailureEvent) {
          // The cloud inbox has no read without claiming: messages wait for a success.
          const briefing = briefingFor('first-tool-use', identity.agentId, env, sessionId);
          return briefing.due
            ? briefing.preview(await cloudRoster(runtime, identity.agentId), [])
            : NO_OUTPUT;
        }
        return NO_OUTPUT;
    }
  }

  /**
   * Never blocks the session: an unidentifiable payload or an unreachable
   * cloud yields no context (and a note on stderr), not a failed hook.
   */
  async function run(
    event: string,
    rawJson: string,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<string> {
    const identity = resolveIdentity(env, { kind: spec.kind, hookPayload: rawJson });
    if (identity === undefined) return NO_OUTPUT;
    const repoRoot = spec.repoRoot(env, rawJson);
    const sessionId = resolveSessionId(env, { kind: spec.kind, hookPayload: rawJson });
    const projectEnv = spec.pinRepoRoot === true ? { ...env, CONCORD_REPO_ROOT: repoRoot } : env;
    const access = cloudAccess(repoRoot, { timeoutMs: HOOK_TIMEOUT_MS }, projectEnv);
    if (access.kind === 'unusable') {
      process.stderr.write(`Concord Cloud could not be reached: ${access.reason}\n`);
      return NO_OUTPUT;
    }
    if (access.kind === 'local') {
      const { openContext } = await import('../context.js');
      return handleLocalHook(
        openContext(repoRoot, projectEnv).repos,
        identity,
        repoRoot,
        event,
        env,
        sessionId,
      );
    }
    try {
      return await handleCloudHook(access.runtime, identity, repoRoot, event, env, sessionId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Concord Cloud could not be reached: ${detail}\n`);
      return NO_OUTPUT;
    }
  }

  return {
    isEvent: (event) => eventNames.includes(event),
    sessionStartOutput,
    promptSubmitOutput,
    endSession,
    handleLocalHook,
    handleCloudHook,
    run,
  };
}
