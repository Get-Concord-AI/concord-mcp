import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';

let repos: Repositories | undefined;

afterEach(() => {
  repos?.db.close();
  repos = undefined;
});

describe('events.listRecent', () => {
  it('returns the newest rows, newest first, bounded by the limit', () => {
    repos = createRepositories(openDatabase(':memory:'));
    for (const detail of ['one', 'two', 'three', 'four', 'five']) {
      repos.events.record({ taskId: 'TASK-1', tool: 'claim_work', status: 'success', detail });
    }

    const recent = repos.events.listRecent(3);

    expect(recent.map((event) => event.detail)).toEqual(['five', 'four', 'three']);
  });

  it('agrees with list(): the tail of the full log, newest first', () => {
    repos = createRepositories(openDatabase(':memory:'));
    for (const detail of ['a', 'b', 'c', 'd']) {
      repos.events.record({ taskId: null, tool: 'claim_work', status: 'success', detail });
    }

    const all = repos.events.list();
    expect(repos.events.listRecent(all.length)).toEqual([...all].reverse());
  });
});
