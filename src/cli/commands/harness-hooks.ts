import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { presentRoster } from '../../artifacts/roster.js';
import { endCloudSession } from '../../cloud/reservations.js';
import type { CloudRuntime } from '../../cloud/runtime.js';
import { recordTurn } from '../../config/session-activity.js';
import type { Repositories } from '../../db/index.js';
import { resolveIdentity, resolveSessionId, type AgentIdentity } from '../../domain/identity.js';
import {
  renderHookPayload,
  renderInboxBody,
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
   * When the harness drops SessionStart's additionalContext (Junie does, per
   * its documented hook limitations), deliver the identity briefing on the
   * session's first UserPromptSubmit instead — the one hook whose context
   * always reaches the model. Delivery is marked per session id (or the
   * agent id when the payload names none) in the machine temp dir, so a
   * resumed session is not briefed twice and `/clear` (a new session id) is.
   */
  readonly briefOnFirstPrompt?: boolean;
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
}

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
  const eventNames: readonly string[] =
    spec.busyTurnEvents === true
      ? [...Object.values(events), postToolUseEvent, stopEvent]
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
   * Prompt-submit context that leads with the session briefing: the same
   * identity text SessionStart would have carried, followed by whatever the
   * inbox drained. Used by harnesses whose SessionStart context never reaches
   * the model (see `briefOnFirstPrompt`).
   */
  function briefedPromptSubmitOutput(
    agentId: string,
    others: readonly RosterLine[],
    messages: readonly DeliverableMessage[],
  ): string {
    const briefing = sessionStartMessage(agentId, others, spec.sessionIdentity);
    const body = messages.length === 0 ? '' : `\n\n${renderInboxBody(messages)}`;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: `${briefing}${body}`,
      },
    });
  }

  /**
   * Whether this is the session's first prompt submit, for harnesses briefing
   * there. The receipt is a marker file in the machine temp dir keyed by the
   * session — the hook payload's session id when it names one, else the agent
   * id (ids carry colons, which Windows filenames forbid, so the key is
   * hashed): an operator-named agent (`CONCORD_AGENT_ID`) still briefs once
   * per conversation, a resumed session keeps its context and is not briefed
   * again, and a new session id — `/clear`, a fresh start — briefs once more.
   */
  function firstPromptBriefingMarker(
    agentId: string,
    env: NodeJS.ProcessEnv,
    sessionId: string | undefined,
  ): string | undefined {
    if (spec.briefOnFirstPrompt !== true) return undefined;
    const hash = createHash('sha256')
      .update(sessionId ?? agentId)
      .digest('hex')
      .slice(0, 24);
    const markerDir = env['CONCORD_HOOK_MARKER_DIR'] ?? tmpdir();
    return join(markerDir, `concord-${spec.kind}-briefed-${hash}`);
  }

  function needsFirstPromptBriefing(
    agentId: string,
    env: NodeJS.ProcessEnv,
    sessionId: string | undefined,
  ): boolean {
    const marker = firstPromptBriefingMarker(agentId, env, sessionId);
    return marker !== undefined && !existsSync(marker);
  }

  function markFirstPromptBriefing(
    agentId: string,
    env: NodeJS.ProcessEnv,
    sessionId: string | undefined,
  ): void {
    const marker = firstPromptBriefingMarker(agentId, env, sessionId);
    if (marker === undefined) return;
    try {
      writeFileSync(marker, agentId, { flag: 'wx' });
    } catch {
      // A lost race or an unwritable temp dir only costs the once-only
      // guarantee — the briefing still reaches the model this once.
    }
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
        return sessionStartOutput(
          identity.agentId,
          presentRoster(repos).filter((peer) => peer.agentId !== identity.agentId),
        );
      case events.promptSubmit: {
        const drained = drainInbox(repos, identity.agentId, spec.kind);
        if (needsFirstPromptBriefing(identity.agentId, env, sessionId)) {
          const output = briefedPromptSubmitOutput(
            identity.agentId,
            presentRoster(repos).filter((peer) => peer.agentId !== identity.agentId),
            drained,
          );
          markFirstPromptBriefing(identity.agentId, env, sessionId);
          return output;
        }
        return promptSubmitOutput(drained);
      }
      case events.sessionEnd:
        recordTurn(identity.agentId, 'ended', env);
        endSession(repos, identity.agentId);
        return NO_OUTPUT;
      default:
        if (spec.busyTurnEvents === true && event === postToolUseEvent) {
          return busyTurnOutput('post-tool-use', drainInbox(repos, identity.agentId, spec.kind));
        }
        if (spec.busyTurnEvents === true && event === stopEvent) {
          return busyTurnOutput(
            'stop',
            drainInbox(repos, identity.agentId, spec.kind, undefined, { ending: true }),
          );
        }
        return NO_OUTPUT;
    }
  }

  /**
   * The cloud has no endpoint disconnect: presence there lapses with
   * `last_seen`, and messages wait for the next session either way. A session's
   * end frees the files it had reserved.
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
        if (needsFirstPromptBriefing(identity.agentId, env, sessionId)) {
          const roster = await cloudRoster(runtime, identity.agentId);
          const drainedFirst = await drainFromCloud(runtime, identity.agentId, spec.kind);
          const briefed = briefedPromptSubmitOutput(identity.agentId, roster, drainedFirst);
          markFirstPromptBriefing(identity.agentId, env, sessionId);
          return briefed;
        }
        const drained = await drainFromCloud(runtime, identity.agentId, spec.kind);
        return promptSubmitOutput(drained);
      }
      case events.sessionEnd:
        await endCloudSession(runtime, identity.agentId, env);
        return NO_OUTPUT;
      default:
        if (spec.busyTurnEvents === true && event === postToolUseEvent) {
          return busyTurnOutput(
            'post-tool-use',
            await drainFromCloud(runtime, identity.agentId, spec.kind),
          );
        }
        if (spec.busyTurnEvents === true && event === stopEvent) {
          return busyTurnOutput(
            'stop',
            await drainFromCloud(runtime, identity.agentId, spec.kind, true),
          );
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
