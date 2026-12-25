import { describe, expect, it } from 'vitest';

import { isWorking } from '../../src/domain/reservation.js';

const MINUTE = 60_000;
const NOW = 1_000 * MINUTE;
const ago = (minutes: number): number => NOW - minutes * MINUTE;

describe('isWorking', () => {
  it.each([
    ['a tool just ran', 'working', 1, 90, true],
    ['a 50-minute build is running', 'working', 50, 90, true],
    ['nothing was heard for over an hour, as after a crash or sleep', 'working', 61, 90, false],
    ['the turn ended a moment ago', 'idle', 0, 5, false],
    ['the turn ended, and a later call shows another has begun', 'idle', 10, 2, true],
    ['the session ended', 'ended', 1, 5, false],
  ] as const)('%s', (_name, state, turnAgo, callAgo, expected) => {
    expect(isWorking({ turn: { state, at: ago(turnAgo) }, calledAt: ago(callAgo) }, NOW)).toBe(
      expected,
    );
  });

  it('goes by its Concord calls alone where the harness has no hooks', () => {
    expect(isWorking({ turn: undefined, calledAt: ago(59) }, NOW)).toBe(true);
    expect(isWorking({ turn: undefined, calledAt: ago(60) }, NOW)).toBe(false);
    expect(isWorking({ turn: undefined, calledAt: 0 }, NOW)).toBe(false);
  });
});
