import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  endCloudSession,
  keepReservations,
  type ReservationKeeper,
} from '../../src/cloud/reservations.js';
import type { CloudRuntime } from '../../src/cloud/runtime.js';
import { readTurn, recordTurn, takeNotice } from '../../src/config/session-activity.js';
import { fakeCloud, ok, type Reply, type Route } from './fake-cloud.js';

const MINUTE = 60_000;
const AGENT = { agentId: 'claude-code:aaaa1111', kind: 'claude-code' };
const RESERVATIONS = '/v1/agents/a-uuid/reservations';
const LOST = {
  file: 'src/a.ts',
  taskKey: 'MINE-1',
  heldByTaskKey: 'THEIRS-2',
  heldByAgentKey: 'codex:bbbb2222',
};

const meta = (capabilities: readonly string[]): Reply =>
  ok({ apiVersion: 1, capabilities, mcp: { endpoint: '/mcp', tools: [] } });
const renewed = (files: number, lost: readonly (typeof LOST)[] = []): Reply =>
  ok({ files, lost, renewAfterSeconds: 300 });

describe('keepReservations', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let clock: number;
  let answer: Reply;
  let capabilities: string[];
  let cloud: ReturnType<typeof fakeCloud>;
  let runtime: CloudRuntime;
  let keeper: ReservationKeeper;

  const count = (method: string): number =>
    cloud.requests.filter((request) => request.method === method && request.path === RESERVATIONS)
      .length;
  /** Lets `minutes` pass as the timer would see them, a minute at a time. */
  const pass = async (minutes: number): Promise<void> => {
    for (let minute = 0; minute < minutes; minute += 1) {
      clock += MINUTE;
      await keeper.look();
    }
  };
  const turn = (state: 'working' | 'idle' | 'ended'): void => {
    recordTurn(AGENT.agentId, state, env, clock);
  };
  /** A reserving call and the renewal that follows it. */
  const startWork = async (): Promise<void> => {
    const before = count('PUT');
    keeper.called(AGENT, 'start_work');
    await expect.poll(() => count('PUT')).toBe(before + 1);
    await keeper.look();
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'reservations-'));
    env = { HOME: home, USERPROFILE: home };
    clock = Date.now();
    answer = renewed(1);
    capabilities = ['file-reservations'];
    const routes: Route[] = [
      ['GET /v1/meta', () => meta(capabilities)],
      ['POST /v1/machines', () => ok({ machine: { id: 'm-uuid' } })],
      ['POST /v1/agents', () => ok({ agent: { id: 'a-uuid' } })],
      ['GET /v1/agents/a-uuid', () => ok({ agent: { id: 'a-uuid' } })],
      [`PUT ${RESERVATIONS}`, () => answer],
      [`DELETE ${RESERVATIONS}`, () => ok({ released: 1 })],
    ];
    cloud = fakeCloud(routes);
    runtime = {
      apiUrl: 'https://api.test',
      bearer: () => Promise.resolve('token'),
      machineKey: 'machine-1',
      projectKey: 'github.com/acme/api',
      repoRoot: home,
      checkoutRoot: home,
      fetch: cloud.fetch,
    };
    keeper = keepReservations(runtime, undefined, env, () => clock);
  });
  afterEach(async () => {
    await keeper.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('renews every five minutes through a 45-minute command that fires no hook', async () => {
    turn('working');
    await startWork();
    await pass(45);
    expect(count('PUT')).toBe(10);
  });

  it('stops once the turn ends, however long the server stays open, and starts with the next', async () => {
    turn('working');
    await startWork();
    clock += MINUTE;
    turn('idle');
    await pass(180);
    expect(count('PUT')).toBe(1);

    turn('working');
    await keeper.look();
    expect(count('PUT')).toBe(2);
  });

  it('gives up on a turn that went silent for an hour', async () => {
    turn('working');
    await startWork();
    await pass(300);
    // At 0, 5, ... 55 minutes; the last keeps the files 15 minutes more.
    expect(count('PUT')).toBe(12);
  });

  it('does not renew on waking from a sleep longer than the work could have lasted', async () => {
    turn('working');
    await startWork();
    clock += 8 * 60 * MINUTE;
    await keeper.look();
    expect(count('PUT')).toBe(1);
  });

  it('goes by Concord calls for a harness without hooks', async () => {
    await startWork();
    await pass(40);
    keeper.called(AGENT, 'update_work');
    await pass(120);
    // Renewed until 60 minutes after the last call, made at 40.
    expect(count('PUT')).toBe(20);
  });

  it('stops asking once the agent has nothing to keep, until it starts work again', async () => {
    turn('working');
    answer = renewed(0);
    await startWork();
    await pass(30);
    keeper.called(AGENT, 'update_work');
    await keeper.look();
    expect(count('PUT')).toBe(1);

    answer = renewed(1);
    await startWork();
    expect(count('PUT')).toBe(2);
  });

  it('retries a failed renewal long before the reservation expires', async () => {
    turn('working');
    answer = { status: 503, json: { error: 'busy' } };
    await startWork();
    answer = renewed(1);
    await pass(1);
    expect(count('PUT')).toBe(2);
  });

  it('tells the agent what it lost, once per loss', async () => {
    turn('working');
    answer = renewed(0, [LOST]);
    await startWork();
    const notice = takeNotice(AGENT.agentId, env);
    expect(notice).toContain('src/a.ts (now THEIRS-2, codex:bbbb2222)');

    await pass(10);
    expect(count('PUT')).toBeGreaterThan(1);
    expect(takeNotice(AGENT.agentId, env)).toBeUndefined();
  });

  it('asks nothing of an API that does not expire reservations', async () => {
    capabilities = [];
    turn('working');
    keeper.called(AGENT, 'start_work');
    await expect.poll(() => cloud.requests.length).toBe(1);
    await pass(30);
    expect(cloud.requests.map((request) => request.path)).toEqual(['/v1/meta']);
  });

  it('frees the files of the agents it served when the client closes', async () => {
    await startWork();
    await keeper.close();
    expect(count('DELETE')).toBe(1);
  });

  it('frees them when a hook says the session ended, and renews no more', async () => {
    turn('working');
    await startWork();
    await endCloudSession(runtime, AGENT.agentId, env);
    expect(count('DELETE')).toBe(1);
    expect(readTurn(AGENT.agentId, env)?.state).toBe('ended');

    clock = Date.now() + 1;
    await pass(30);
    expect(count('PUT')).toBe(1);
  });

  it('keeps the files of a session whose server restarted while it worked', async () => {
    await keeper.close();
    keeper = keepReservations(runtime, AGENT, env, () => clock);
    await keeper.look();
    expect(count('PUT')).toBe(0);

    turn('working');
    await keeper.look();
    expect(count('PUT')).toBe(1);
  });

  describe('renewals that overlap something else', () => {
    /** Holds every PUT until told to answer it. */
    let answerPut: () => void;
    let asked: number;
    const order: string[] = [];

    beforeEach(() => {
      order.length = 0;
      asked = 0;
      const plain = runtime.fetch;
      const held = new Promise<void>((resolve) => (answerPut = resolve));
      runtime = {
        ...runtime,
        fetch: async (input, init) => {
          const method = init?.method ?? 'GET';
          if (method === 'PUT') {
            asked += 1;
            await held;
          }
          const response = await plain(input, init);
          if (method === 'PUT' || method === 'DELETE') order.push(method);
          return response;
        },
      };
      keeper = keepReservations(runtime, AGENT, env, () => clock);
      turn('working');
    });

    it('renews again for work started while one that saw nothing was under way', async () => {
      answer = renewed(0);
      const early = keeper.look();
      keeper.called(AGENT, 'start_work');
      answerPut();
      await early;
      answer = renewed(1);
      await keeper.look();
      expect(count('PUT')).toBe(2);
    });

    it('frees the files after it, not before, when the client closes', async () => {
      const last = keeper.look();
      await expect.poll(() => asked).toBe(1);
      const closed = keeper.close();
      answerPut();
      await Promise.all([last, closed]);
      expect(order).toEqual(['PUT', 'DELETE']);
    });

    it('frees them again when the session ended meanwhile', async () => {
      const last = keeper.look();
      turn('ended');
      answerPut();
      await last;
      expect(order).toEqual(['PUT', 'DELETE']);
    });
  });

  it('frees nothing on closing when it never kept anything', async () => {
    await startWork();
    const idle = keepReservations(runtime, AGENT, env, () => clock);
    await idle.close();
    expect(count('DELETE')).toBe(0);
  });

  it('leaves files alone that another window with the same chosen id is working on', async () => {
    env = { ...env, CONCORD_AGENT_ID: AGENT.agentId };
    keeper = keepReservations(runtime, undefined, env, () => clock);
    await startWork();
    turn('working');
    await keeper.close();
    expect(count('DELETE')).toBe(0);
  });

  it('starts renewing within the hour once the API it runs against can', async () => {
    capabilities = [];
    turn('working');
    keeper.called(AGENT, 'start_work');
    await expect.poll(() => cloud.requests.length).toBe(1);
    await keeper.look();
    capabilities = ['file-reservations'];
    await pass(30);
    turn('working');
    await pass(30);
    expect(count('PUT')).toBe(1);
  });
});
