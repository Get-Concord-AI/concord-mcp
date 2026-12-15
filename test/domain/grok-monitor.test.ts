import { describe, expect, it } from 'vitest';

import { grokMonitorCommand, grokMonitorNudge } from '../../src/domain/grok-monitor.js';

const AGENT = 'grok:1094f0e0';

function stop(fields: Record<string, unknown>): string {
  return JSON.stringify({ hook_event_name: 'Stop', reason: 'end_turn', ...fields });
}

describe('grokMonitorNudge', () => {
  it('asks for the monitor, agent id included, when none is running', () => {
    const nudge = grokMonitorNudge(stop({ backgroundTasks: [] }), AGENT, false);
    expect(nudge).toContain(grokMonitorCommand(AGENT));
    expect(grokMonitorCommand(AGENT)).toBe(
      'concord inbox watch --agent grok:1094f0e0 --provider grok',
    );
  });

  it('stays quiet once a Concord monitor is running', () => {
    const tasks = [
      { id: 't1', type: 'monitor', status: 'running', description: grokMonitorCommand(AGENT) },
    ];
    expect(grokMonitorNudge(stop({ backgroundTasks: tasks }), AGENT, false)).toBeUndefined();
  });

  it('trusts the active receiver lease with free-text Grok monitor descriptions', () => {
    const tasks = [
      { id: 't1', type: 'monitor', status: 'running', description: '[monitor] Concord inbox' },
    ];
    expect(grokMonitorNudge(stop({ backgroundTasks: tasks }), AGENT, true)).toBeUndefined();
    expect(grokMonitorNudge(stop({ backgroundTasks: tasks }), AGENT, false)).toBeDefined();
  });

  it('asks again at the next turn after a running monitor dies', () => {
    const empty = stop({ backgroundTasks: [] });
    const running = stop({ backgroundTasks: [{ command: grokMonitorCommand(AGENT) }] });
    expect(grokMonitorNudge(empty, AGENT, false)).toBeDefined();
    expect(grokMonitorNudge(running, AGENT, true)).toBeUndefined();
    expect(grokMonitorNudge(empty, AGENT, true)).toBeUndefined();
    expect(grokMonitorNudge(empty, AGENT, false)).toBeDefined();
  });

  it('ignores unrelated monitors', () => {
    const tasks = [{ id: 't1', type: 'monitor', status: 'running', description: 'tail -f log' }];
    expect(grokMonitorNudge(stop({ backgroundTasks: tasks }), AGENT, false)).toBeDefined();
  });

  it('never nudges twice in a row, inside a subagent, or at session end', () => {
    expect(grokMonitorNudge(stop({ stopHookActive: true }), AGENT, false)).toBeUndefined();
    expect(grokMonitorNudge(stop({ subagentType: 'explore' }), AGENT, false)).toBeUndefined();
    expect(grokMonitorNudge(stop({ reason: 'session_end' }), AGENT, false)).toBeUndefined();
  });

  it('stays quiet on a payload it cannot read', () => {
    expect(grokMonitorNudge('', AGENT, false)).toBeUndefined();
    expect(grokMonitorNudge('{"backgroundTasks": 3}', AGENT, false)).toBeUndefined();
  });
});
