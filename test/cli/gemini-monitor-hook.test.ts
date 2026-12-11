import { mkdtempSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runGeminiMonitorHook } from '../../src/cli/commands/gemini-monitor-hook.js';
import {
  LISTENER_NUDGE_COOLDOWN_MS,
  takeListenerNudge,
} from '../../src/cli/commands/listener-nudge-cooldown.js';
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
  const home = mkdtempSync(join(tmpdir(), 'concord-gemini-home-'));
  return { cwd, env: { ...process.env, HOME: home, USERPROFILE: home, CONCORD_REPO_ROOT: cwd } };
}

describe('Gemini BeforeAgent listener recovery', () => {
  it('adds hook context when the listener is missing, stops while live, and resumes after expiry', async () => {
    const { cwd, env } = fixture();
    const { repos } = openContext(cwd, env);
    registerPullEndpoint(repos, AGENT, 'gemini', Date.now(), monitorCapabilityFor('gemini'));
    const endpoint = repos.agentEndpoints.getByAgent(AGENT);
    if (endpoint === undefined) throw new Error('Missing endpoint');

    const asked = Date.now();
    const first = await runGeminiMonitorHook(payload, cwd, env, asked);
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
    const later = asked + LISTENER_NUDGE_COOLDOWN_MS;
    expect(await runGeminiMonitorHook(payload, cwd, env, later)).toBe(first);
  });

  it('does not repeat an ignored reminder on every prompt', async () => {
    const { cwd, env } = fixture();
    openContext(cwd, env);
    const asked = Date.now();
    const first = await runGeminiMonitorHook(payload, cwd, env, asked);
    expect(first).not.toBe('{}');
    expect(await runGeminiMonitorHook(payload, cwd, env, asked + 1)).toBe('{}');
    const later = asked + LISTENER_NUDGE_COOLDOWN_MS;
    expect(await runGeminiMonitorHook(payload, cwd, env, later - 1)).toBe('{}');
    expect(await runGeminiMonitorHook(payload, cwd, env, later)).toBe(first);
  });

  it('keeps no record once its cooldown is over', () => {
    const { env } = fixture();
    const dir = join(env['HOME'] ?? '', '.concord', 'listener-nudges');
    expect(takeListenerNudge('gemini:old', env)).toBe(true);
    const [old] = readdirSync(dir);
    const before = new Date(Date.now() - LISTENER_NUDGE_COOLDOWN_MS - 60_000);
    utimesSync(join(dir, old ?? ''), before, before);
    expect(takeListenerNudge('gemini:new', env)).toBe(true);
    expect(readdirSync(dir)).toHaveLength(1);
    expect(readdirSync(dir)).not.toContain(old);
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
