import { describe, expect, it } from 'vitest';

import {
  agentIdForSession,
  parseCodexRequestIdentityMetadata,
  parseOpenCodeRequestIdentityMetadata,
  parseRequestIdentityMetadata,
  resolveActorId,
  resolveCodexRequestIdentity,
  resolveOpenCodeRequestIdentity,
  resolveRequestIdentity,
  resolveServerIdentity,
} from '../../src/domain/identity.js';

/**
 * The environment Codex gives an MCP server, matching `CODEX_MCP_ENV` in
 * `test/e2e/drivers/codex.ts`. None of these variables names the session.
 */
const CODEX_MCP_ENV = {
  HOME: '/home/codex',
  LANG: 'C.UTF-8',
  LOGNAME: 'codex',
  PATH: '/usr/bin',
  SHELL: '/bin/bash',
  TERM: 'xterm',
  TMPDIR: '/tmp',
  USER: 'codex',
};

const firstThread = '01a2aa02-9f80-7230-ba1d-76e7371132e6';
const secondThread = '01a2aa02-9f80-7230-ba1d-76e7371132e7';

/** Fields codex-cli 0.180.0 sends beside `threadId`. None of them is the thread. */
const decoys = {
  windowId: `${firstThread}:0`,
  turn_id: '01a2aa02-9fb4-7163-8239-5520f4ee99db',
  sessionId: firstThread,
  progressToken: { threadId: 'nested-thread', progressToken: 1 },
};

describe('resolveCodexRequestIdentity', () => {
  it('hashes two thread ids to two codex ids on the same empty Codex env', () => {
    expect(resolveServerIdentity(CODEX_MCP_ENV)).toBeUndefined();

    const first = resolveCodexRequestIdentity(
      parseRequestIdentityMetadata({ ...decoys, threadId: firstThread }),
    );
    const second = resolveCodexRequestIdentity(
      parseRequestIdentityMetadata({ ...decoys, threadId: secondThread }),
    );

    expect(first).toEqual({
      agentId: agentIdForSession('codex', firstThread),
      kind: 'codex',
      origin: 'session',
    });
    expect(second).toEqual({
      agentId: agentIdForSession('codex', secondThread),
      kind: 'codex',
      origin: 'session',
    });
    expect(first?.agentId).not.toBe(second?.agentId);
    expect(JSON.stringify(first)).not.toContain(firstThread);
    expect(JSON.stringify(second)).not.toContain(secondThread);
    expect(resolveServerIdentity(CODEX_MCP_ENV)).toBeUndefined();
  });

  it('does not read windowId, turn_id, sessionId or a nested progressToken', () => {
    expect(parseCodexRequestIdentityMetadata(decoys)).toBeUndefined();
    expect(parseRequestIdentityMetadata(decoys)).toBeUndefined();
    expect(resolveCodexRequestIdentity(undefined)).toBeUndefined();
    expect(parseCodexRequestIdentityMetadata({ threadId: '   ' })).toBeUndefined();
    expect(parseCodexRequestIdentityMetadata({ threadId: { progressToken: 1 } })).toBeUndefined();
  });

  it('keeps the supplied agent id when the Codex env has no thread id', () => {
    expect(resolveServerIdentity(CODEX_MCP_ENV)).toBeUndefined();
    expect(resolveRequestIdentity(parseRequestIdentityMetadata(decoys), undefined)).toBeUndefined();
    expect(resolveActorId(undefined, 'codex:1a2b3c4d')).toBe('codex:1a2b3c4d');
  });

  it('keeps an OpenCode session id when threadId is absent or blank', () => {
    const sessionId = 'ses_private_opencode_session';
    const parsed = parseRequestIdentityMetadata({
      ...decoys,
      'ai.opencode/sessionID': sessionId,
      threadId: '   ',
    });

    expect(parsed).toEqual({ sessionId });
    expect(
      parseOpenCodeRequestIdentityMetadata({
        ...decoys,
        'ai.opencode/sessionID': sessionId,
      })?.sessionId,
    ).toBe(sessionId);
    expect(resolveOpenCodeRequestIdentity(parsed)).toEqual({
      agentId: agentIdForSession('opencode', sessionId),
      kind: 'opencode',
      origin: 'session',
    });
    expect(resolveRequestIdentity(parsed, 'opencode')).toEqual({
      agentId: agentIdForSession('opencode', sessionId),
      kind: 'opencode',
      origin: 'session',
    });
    expect(resolveRequestIdentity(parsed, undefined)).toBeUndefined();
  });

  it('lets a thread id win over an OpenCode session id only for Codex', () => {
    const sessionId = 'ses_private_opencode_session';
    const parsed = parseRequestIdentityMetadata({
      ...decoys,
      threadId: secondThread,
      'ai.opencode/sessionID': sessionId,
    });

    expect(parsed).toEqual({ sessionId, threadId: secondThread });
    expect(resolveRequestIdentity(parsed, undefined)?.agentId).toBe(
      agentIdForSession('codex', secondThread),
    );
    expect(resolveRequestIdentity(parsed, 'codex')?.agentId).toBe(
      agentIdForSession('codex', secondThread),
    );
    expect(resolveRequestIdentity(parsed, 'opencode')).toEqual({
      agentId: agentIdForSession('opencode', sessionId),
      kind: 'opencode',
      origin: 'session',
    });
  });

  it('does not resolve a non-Codex client as codex when threadId is present', () => {
    const parsed = parseRequestIdentityMetadata({ ...decoys, threadId: firstThread });

    for (const kind of ['opencode', 'claude-code', 'grok', 'antigravity']) {
      const resolved = resolveRequestIdentity(parsed, kind);
      expect(resolved?.kind).not.toBe('codex');
      expect(resolved?.agentId ?? '').not.toMatch(/^codex:/u);
    }
  });
});
