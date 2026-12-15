import { describe, expect, it } from 'vitest';

import { listenerNudge } from '../../src/domain/listener-nudge.js';

describe('listenerNudge', () => {
  it('asks only an eligible session with no known listener', () => {
    expect(listenerNudge({ eligible: true, receiverIsActive: false }, 'Start it.')).toBe(
      'Concord: this session is not watching for messages from other agents. Start it.',
    );
    expect(
      listenerNudge({ eligible: false, receiverIsActive: false }, 'Start it.'),
    ).toBeUndefined();
    expect(listenerNudge({ eligible: true, receiverIsActive: true }, 'Start it.')).toBeUndefined();
    expect(
      listenerNudge(
        { eligible: true, receiverIsActive: false, listenerInBackground: true },
        'Start it.',
      ),
    ).toBeUndefined();
  });
});
