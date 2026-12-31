import { describe, expect, it } from 'vitest';

import type { PresenceEntry } from '../../src/domain/presence.js';
import { renderRosterLines } from '../../src/domain/presence-render.js';

function entry(overrides: Partial<PresenceEntry> = {}): PresenceEntry {
  return {
    agentId: 'claude-code:demo',
    kind: 'claude-code',
    owner: null,
    summary: null,
    status: 'active',
    executionStatus: 'executing',
    liveness: 'live',
    lastSeen: '2026-01-01T09:00:00.000Z',
    ageSeconds: 5,
    heartbeatAt: '2026-01-01T09:00:00.000Z',
    heartbeatLiveness: 'live',
    heartbeatAgeSeconds: 5,
    activityAt: null,
    activityAgeSeconds: null,
    summaryUpdatedAt: null,
    summaryAgeSeconds: null,
    ...overrides,
  };
}

describe('renderRosterLines', () => {
  it('says none for an empty roster', () => {
    expect(renderRosterLines([])).toEqual(['  none']);
  });

  it('renders one indented line per agent with its state and signals', () => {
    const [line] = renderRosterLines([entry()]);

    expect(line).toBe(
      '  claude-code:demo   live/active          -  (heartbeat 5s ago, no activity)',
    );
  });

  it('formats ages in seconds, minutes and hours', () => {
    expect(renderRosterLines([entry({ heartbeatAgeSeconds: 59 })])[0]).toContain(
      'heartbeat 59s ago',
    );
    expect(renderRosterLines([entry({ heartbeatAgeSeconds: 60 })])[0]).toContain(
      'heartbeat 1m ago',
    );
    expect(renderRosterLines([entry({ heartbeatAgeSeconds: 3_600 })])[0]).toContain(
      'heartbeat 1h ago',
    );
    expect(renderRosterLines([entry({ activityAgeSeconds: 125 })])[0]).toContain('activity 2m ago');
  });

  it('shows the summary and its age when there is one', () => {
    const [line] = renderRosterLines([
      entry({ summary: 'building retry handling', summaryAgeSeconds: 90, activityAgeSeconds: 30 }),
    ]);

    expect(line).toContain('building retry handling');
    expect(line).toContain('activity 30s ago, summary 1m old');
  });
});
