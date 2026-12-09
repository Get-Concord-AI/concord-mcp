import { describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { missingTaskError } from '../../src/tools/agent-messages.js';

describe('a task this workspace does not hold', () => {
  it('names the workspace and how to reach the task’s own', () => {
    const repos = { ...createRepositories(openDatabase(':memory:')), checkoutRoot: '/work/app' };

    const { message } = missingTaskError(repos, 'TASK-ELSEWHERE');

    expect(message).toContain('Task TASK-ELSEWHERE does not exist in this workspace (/work/app).');
    expect(message).toContain('pass the task’s workspace_id');
    expect(message).toContain('call start_work first');
  });
});
