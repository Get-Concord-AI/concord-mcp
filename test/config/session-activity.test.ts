import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  leaveNotice,
  readTurn,
  recordTurn,
  takeNotice,
} from '../../src/config/session-activity.js';

describe('session activity', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'session-activity-'));
    env = { HOME: home, USERPROFILE: home };
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps the latest turn of each agent apart', () => {
    recordTurn('claude-code:a', 'working', env, 1);
    recordTurn('claude-code:a', 'idle', env, 2);
    recordTurn('codex:b', 'working', env, 3);

    expect(readTurn('claude-code:a', env)).toEqual({ state: 'idle', at: 2 });
    expect(readTurn('codex:b', env)).toEqual({ state: 'working', at: 3 });
    expect(readTurn('codex:unknown', env)).toBeUndefined();
  });

  it('gives a notice once', () => {
    leaveNotice('codex:b', 'a.ts was taken', env);

    expect(takeNotice('codex:a', env)).toBeUndefined();
    expect(takeNotice('codex:b', env)).toBe('a.ts was taken');
    expect(takeNotice('codex:b', env)).toBeUndefined();
  });

  it('forgets sessions that ended long ago', () => {
    recordTurn('codex:old', 'ended', env);
    const dir = join(home, '.concord', 'sessions');
    for (const name of readdirSync(dir)) utimesSync(join(dir, name), 1, 1);

    recordTurn('codex:new', 'ended', env);

    expect(readTurn('codex:old', env)).toBeUndefined();
    expect(readTurn('codex:new', env)?.state).toBe('ended');
  });

  it('never fails a hook over a home it cannot write', () => {
    const file = join(home, 'file');
    writeFileSync(file, '');
    const broken = { HOME: file, USERPROFILE: file };

    recordTurn('codex:b', 'working', broken);
    leaveNotice('codex:b', 'text', broken);

    expect(readTurn('codex:b', broken)).toBeUndefined();
    expect(takeNotice('codex:b', broken)).toBeUndefined();
  });
});
