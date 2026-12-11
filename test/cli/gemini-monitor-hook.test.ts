import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runGeminiMonitorHook } from '../../src/cli/commands/gemini-monitor-hook.js';
import { registerPullEndpoint } from '../../src/cli/commands/inbox.js';
import { openContext } from '../../src/cli/context.js';
import { monitorCapabilityFor } from '../../src/domain/delivery.js';
import { agentIdForSession } from '../../src/domain/identity.js';

const SESSION = 'gemini-session';
const AGENT = agentIdForSession('gemini', SESSION);
const payload = JSON.stringify({ hook_event_name: 'BeforeAgent', session_id: SESSION });
const response = z.object({
  hookSpecificOutput: z.object({
    hookEventName: z.literal('BeforeAgent'),
    additionalContext: z.string(),
  }),
});

function fixture(): { cwd: string; env: NodeJS.ProcessEnv } {
  const cwd = mkdtempSync(join(tmpdir(), 'concord-gemini-hook-'));
  return { cwd, env: { ...process.env, CONCORD_REPO_ROOT: cwd } };
}

describe('Gemini BeforeAgent listener recovery', () => {
  it('adds hook context when the listener is missing, stops while live, and resumes after expiry', async () => {
    const { cwd, env } = fixture();
    const { repos } = openContext(cwd, env);
    registerPullEndpoint(repos, AGENT, 'gemini', Date.now(), monitorCapabilityFor('gemini'));
    const endpoint = repos.agentEndpoints.getByAgent(AGENT);
    if (endpoint === undefined) throw new Error('Missing endpoint');

    const first = await runGeminiMonitorHook(payload, cwd, env);
    const parsed = response.parse(JSON.parse(first));
    expect(parsed.hookSpecificOutput.additionalContext).toContain(
      `concord inbox watch --agent ${AGENT} --provider gemini --once`,
    );
    expect(parsed.hookSpecificOutput.additionalContext).toContain('is_background: true');
    expect(first).not.toContain('userMessage');

    repos.agentEndpoints.heartbeatReceiver(
      endpoint.endpointId,
      new Date(Date.now() + 10_000).toISOString(),
    );
    expect(await runGeminiMonitorHook(payload, cwd, env)).toBe('{}');
    expect(await runGeminiMonitorHook(payload, cwd, env)).toBe('{}');

    repos.agentEndpoints.heartbeatReceiver(
      endpoint.endpointId,
      new Date(Date.now() - 1).toISOString(),
    );
    expect(await runGeminiMonitorHook(payload, cwd, env)).toBe(first);
  });

  it('does not nudge outside a workspace or inside a subagent', async () => {
    const { cwd, env } = fixture();
    expect(await runGeminiMonitorHook(payload, cwd, env)).toBe('{}');
    openContext(cwd, env);
    const subagent = JSON.stringify({
      hook_event_name: 'BeforeAgent',
      session_id: SESSION,
      agent_id: 'child',
    });
    expect(await runGeminiMonitorHook(subagent, cwd, env)).toBe('{}');
    expect(await runGeminiMonitorHook('{}', cwd, env)).toBe('{}');
  });
});
