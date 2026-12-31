import { describe, expect, it } from 'vitest';

import {
  agentIdForSession,
  liveSessionIdentity,
  parseOpenCodeRequestIdentityMetadata,
  resolveActorId,
  resolveIdentity,
  resolveOpenCodeRequestIdentity,
  resolveServerIdentity,
  UNRESOLVED_IDENTITY_MESSAGE,
} from '../../src/domain/identity.js';

const SESSION = 'a1b2c3d4-e5f6-7890';

describe('resolveIdentity', () => {
  it('asks an Amp agent for its own id instead of borrowing an inherited session', () => {
    const inherited = { CLAUDE_CODE_SESSION_ID: SESSION, CONCORD_AGENT_KIND: 'amp' };
    expect(resolveServerIdentity(inherited)).toBeUndefined();
    expect(resolveActorId(undefined, 'amp:alpha', 'amp')).toBe('amp:alpha');
    expect(() => resolveActorId(undefined, undefined, 'amp')).toThrow('amp:<short name>');
  });
  it('asks a Crush agent for the id its hook gave it instead of borrowing an inherited session', () => {
    const inherited = { CLAUDE_CODE_SESSION_ID: SESSION, CONCORD_AGENT_KIND: 'crush' };
    expect(resolveServerIdentity(inherited)).toBeUndefined();
    expect(resolveActorId(undefined, 'crush:1234abcd', 'crush')).toBe('crush:1234abcd');
    expect(() => resolveActorId(undefined, undefined, 'crush')).toThrow('agent_id: "crush:<id>"');
  });
  it('binds the OpenHands server to the current conversation even inside another harness', () => {
    const env = {
      CONCORD_AGENT_KIND: 'openhands',
      CLAUDE_CODE_SESSION_ID: 'outer-session',
      CONCORD_OPENHANDS_CONVERSATION_ID: SESSION,
    };
    const parent = resolveServerIdentity(env);
    expect(parent).toEqual({
      kind: 'openhands',
      origin: 'session',
      agentId: agentIdForSession('openhands', SESSION),
    });
    expect(
      resolveServerIdentity({ ...env, CONCORD_OPENHANDS_CONVERSATION_ID: 'child' })?.agentId,
    ).toBe(agentIdForSession('openhands', 'child'));
    expect(
      resolveServerIdentity({ ...env, CONCORD_OPENHANDS_CONVERSATION_ID: '' }),
    ).toBeUndefined();
  });
  it('only uses the OpenHands conversation variable for an explicitly bound server', () => {
    const inherited = { CONCORD_OPENHANDS_CONVERSATION_ID: SESSION };
    expect(resolveServerIdentity(inherited)).toBeUndefined();
    expect(
      resolveServerIdentity({ ...inherited, COPILOT_AGENT_SESSION_ID: 'copilot-child' }),
    ).toEqual({
      kind: 'copilot-cli',
      origin: 'session',
      agentId: agentIdForSession('copilot-cli', 'copilot-child'),
    });
  });

  it('uses an explicit DeepSeek identity without borrowing inherited harness sessions', () => {
    const inherited = { CLAUDE_CODE_SESSION_ID: SESSION, AGENT_SESSION_ID: 'goose-parent' };
    expect(resolveIdentity(inherited, { kind: 'deepseek' })).toBeUndefined();
    expect(
      resolveIdentity(
        { ...inherited, CONCORD_AGENT_ID: 'deepseek:session-a' },
        {
          kind: 'deepseek',
        },
      ),
    ).toEqual({ agentId: 'deepseek:session-a', kind: 'deepseek', origin: 'operator' });
    expect(resolveActorId(undefined, 'deepseek:registered-session')).toBe(
      'deepseek:registered-session',
    );
    expect(() => resolveActorId(undefined, undefined)).toThrow(UNRESOLVED_IDENTITY_MESSAGE);
  });
  it('derives identity from the session alone, so a plain session needs no setup', () => {
    const identity = resolveIdentity({ CLAUDE_CODE_SESSION_ID: SESSION });

    expect(identity?.agentId).toMatch(/^claude-code:[0-9a-f]{8}$/);
    expect(identity?.kind).toBe('claude-code');
    expect(identity?.origin).toBe('session');
  });

  it('gives the MCP server and the relay in one session the same id', () => {
    const env = { CLAUDE_CODE_SESSION_ID: SESSION };

    // No kind: the MCP server is told nothing. With a kind: the CLI passes
    // --provider. Both must land on the same agent, or messages bounce.
    expect(resolveIdentity(env)?.agentId).toBe(
      resolveIdentity(env, { kind: 'claude-code' })?.agentId,
    );
  });

  it('prefers an operator-chosen name over the derived slug', () => {
    const identity = resolveIdentity({
      CONCORD_AGENT_ID: 'alpha',
      CLAUDE_CODE_SESSION_ID: SESSION,
    });

    expect(identity?.agentId).toBe('alpha');
    expect(identity?.origin).toBe('operator');
  });

  it('reads a session id a client passes on stdin instead of the environment', () => {
    const identity = resolveIdentity(
      {},
      { kind: 'codex', hookPayload: JSON.stringify({ session_id: SESSION }) },
    );

    expect(identity?.agentId).toBe(agentIdForSession('codex', SESSION));
    expect(identity?.origin).toBe('hook');
  });

  it('derives a Hermes identity from the session id passed to its MCP child', () => {
    const identity = resolveIdentity({ HERMES_SESSION_ID: SESSION }, { kind: 'hermes' });

    expect(identity?.agentId).toBe(agentIdForSession('hermes', SESSION));
    expect(identity?.kind).toBe('hermes');
    expect(identity?.origin).toBe('session');
  });

  it('derives a Goose identity from the session id Goose exports to extensions', () => {
    const identity = resolveIdentity({ AGENT_SESSION_ID: '20261009_4' });

    expect(identity?.agentId).toBe(agentIdForSession('goose', '20261009_4'));
    expect(identity?.kind).toBe('goose');
  });

  it('derives an Antigravity identity from ANTIGRAVITY_CONVERSATION_ID and ANTIGRAVITY_SESSION_ID', () => {
    const fromConv = resolveIdentity({ ANTIGRAVITY_CONVERSATION_ID: 'conv-123' });
    expect(fromConv?.agentId).toBe(agentIdForSession('antigravity', 'conv-123'));
    expect(fromConv?.kind).toBe('antigravity');
    expect(fromConv?.origin).toBe('session');

    const fromSession = resolveIdentity({ ANTIGRAVITY_SESSION_ID: 'sess-456' });
    expect(fromSession?.agentId).toBe(agentIdForSession('antigravity', 'sess-456'));
    expect(fromSession?.kind).toBe('antigravity');
  });

  it('reads conversation_id and conversationId from an Antigravity hook payload', () => {
    const snakeCase = resolveIdentity(
      {},
      { kind: 'antigravity', hookPayload: JSON.stringify({ conversation_id: 'conv-snake' }) },
    );
    expect(snakeCase?.agentId).toBe(agentIdForSession('antigravity', 'conv-snake'));
    expect(snakeCase?.origin).toBe('hook');

    const camelCase = resolveIdentity(
      {},
      { kind: 'antigravity', hookPayload: JSON.stringify({ conversationId: 'conv-camel' }) },
    );
    expect(camelCase?.agentId).toBe(agentIdForSession('antigravity', 'conv-camel'));
    expect(camelCase?.origin).toBe('hook');
  });

  it('returns undefined when ANTIGRAVITY_AGENT is set without a conversation or session ID', () => {
    expect(resolveIdentity({ ANTIGRAVITY_AGENT: '1' }, { kind: 'antigravity' })).toBeUndefined();
    expect(resolveIdentity({ ANTIGRAVITY_AGENT: '1' })).toBeUndefined();
  });

  it('never lets one client borrow another client session id', () => {
    // A Codex or Antigravity session must not fall through to the Claude
    // Code environment and register codex/antigravity:<hash of a Claude session>.
    expect(resolveIdentity({ CLAUDE_CODE_SESSION_ID: SESSION }, { kind: 'codex' })).toBeUndefined();
    expect(
      resolveIdentity({ CLAUDE_CODE_SESSION_ID: SESSION }, { kind: 'antigravity' }),
    ).toBeUndefined();
  });

  it('returns undefined rather than inventing an id when nothing identifies the session', () => {
    // An invented id looks registered while being unreachable — the exact
    // failure this module exists to prevent.
    expect(resolveIdentity({})).toBeUndefined();
    expect(resolveIdentity({ CLAUDE_CODE_SESSION_ID: '   ' })).toBeUndefined();
  });

  it('gives different sessions different ids, including ones started in the same second', () => {
    const first = resolveIdentity({
      CLAUDE_CODE_SESSION_ID: '019467a0-0000-7000-8000-000000000001',
    });
    const second = resolveIdentity({
      CLAUDE_CODE_SESSION_ID: '019467a0-0000-7000-8000-000000000002',
    });

    expect(first?.agentId).not.toBe(second?.agentId);
  });
});

describe('resolveOpenCodeRequestIdentity', () => {
  it('hashes OpenCode V2 request metadata without returning the opaque session ID', () => {
    const rawSessionId = 'ses_private-open-code-session';
    const metadata = parseOpenCodeRequestIdentityMetadata({
      'ai.opencode/sessionID': rawSessionId,
    });
    const identity = resolveOpenCodeRequestIdentity(metadata);

    expect(identity).toEqual({
      agentId: agentIdForSession('opencode', rawSessionId),
      kind: 'opencode',
      origin: 'session',
    });
    expect(JSON.stringify(identity)).not.toContain(rawSessionId);
  });

  it('ignores absent or malformed request metadata', () => {
    expect(parseOpenCodeRequestIdentityMetadata(undefined)).toBeUndefined();
    expect(parseOpenCodeRequestIdentityMetadata(null)).toBeUndefined();
    expect(parseOpenCodeRequestIdentityMetadata({ 'ai.opencode/sessionID': '  ' })).toBeUndefined();
    expect(parseOpenCodeRequestIdentityMetadata({ 'ai.opencode/sessionID': 1 })).toBeUndefined();
    expect(resolveOpenCodeRequestIdentity(undefined)).toBeUndefined();
  });
});

describe('resolveActorId', () => {
  const session = {
    agentId: 'claude-code:abcd1234',
    kind: 'claude-code',
    origin: 'session',
  } as const;

  it('uses the resolved session identity', () => {
    expect(resolveActorId(session, undefined)).toBe('claude-code:abcd1234');
  });

  it('ignores a supplied id so an agent cannot act as one of its peers', () => {
    expect(resolveActorId(session, 'claude-code:99999999')).toBe('claude-code:abcd1234');
  });

  it('falls back to a supplied id only where the session is invisible', () => {
    // Codex scrubs the environment of the processes it spawns, so its MCP
    // server cannot see the session; its SessionStart hook tells the model the id.
    expect(resolveActorId(undefined, 'codex:1a2b3c4d')).toBe('codex:1a2b3c4d');
  });

  it('explains how to fix an unidentifiable caller instead of minting an id', () => {
    expect(() => resolveActorId(undefined, undefined)).toThrow(UNRESOLVED_IDENTITY_MESSAGE);
    expect(() => resolveActorId(undefined, '  ')).toThrow(UNRESOLVED_IDENTITY_MESSAGE);
  });
});

describe('liveSessionIdentity', () => {
  const env = {
    agentId: 'claude-code:aaaabbbb',
    kind: 'claude-code',
    origin: 'session',
  } as const;

  it('corrects the env identity when a hook binding names the live session', () => {
    const result = liveSessionIdentity(env, {
      agentId: 'claude-code:ccccdddd',
      kind: 'claude-code',
    });
    expect(result.identity?.agentId).toBe('claude-code:ccccdddd');
    expect(result.identity?.origin).toBe('hook');
    expect(result.drifted).toBe(true);
  });

  it('reports no drift when the binding confirms the env identity', () => {
    const result = liveSessionIdentity(env, {
      agentId: 'claude-code:aaaabbbb',
      kind: 'claude-code',
    });
    expect(result.identity?.agentId).toBe('claude-code:aaaabbbb');
    expect(result.drifted).toBe(false);
  });

  it('never mints an identity for a session-invisible server from a binding alone', () => {
    const result = liveSessionIdentity(undefined, {
      agentId: 'claude-code:ccccdddd',
      kind: 'claude-code',
    });
    expect(result.identity).toBeUndefined();
    expect(result.drifted).toBe(false);
  });
});

describe('liveSessionIdentity binding proof', () => {
  it('rejects a binding of another kind — a nested client keeps its own identity', () => {
    const result = liveSessionIdentity(
      { agentId: 'grok:11112222', kind: 'grok', origin: 'session' },
      { agentId: 'claude-code:aaaabbbb', kind: 'claude-code' },
    );
    expect(result.identity?.agentId).toBe('grok:11112222');
    expect(result.drifted).toBe(false);
  });

  it('never overrides an operator-chosen identity', () => {
    const result = liveSessionIdentity(
      { agentId: 'operator:chosen', kind: 'operator', origin: 'operator' },
      { agentId: 'operator:other', kind: 'operator' },
    );
    expect(result.identity?.agentId).toBe('operator:chosen');
    expect(result.drifted).toBe(false);
  });
});

it('keeps OpenClaw agents distinct and requires an explicit ID', () => {
  const identity = resolveServerIdentity({
    CONCORD_AGENT_KIND: 'openclaw',
    CLAUDE_CODE_SESSION_ID: SESSION,
  });
  expect(identity).toBeUndefined();
  expect(resolveActorId(identity, 'openclaw:main', 'openclaw')).toBe('openclaw:main');
  expect(resolveActorId(identity, 'openclaw:research', 'openclaw')).toBe('openclaw:research');
  expect(() => resolveActorId(identity, undefined, 'openclaw')).toThrow('Pass agent_id');
});
