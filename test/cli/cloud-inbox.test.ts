import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  agentCachePath,
  readAgentState,
  takeDrainKey,
  updateAgentState,
  type CloudRuntime,
} from '../../src/cloud/runtime.js';
import { ensureMachineKey, writeCredentials } from '../../src/cloud/settings.js';
import {
  clientGone,
  cloudAccess,
  drainFromCloud,
  drainFromCloudCapped,
  FALLBACK_HEAD_START_MS,
  registerInCloud,
  watchCloud,
  watching,
} from '../../src/cli/commands/cloud-inbox.js';
import type { DeliverableMessage } from '../../src/domain/pull-inbox.js';
import { fakeCloud, ok, type Route } from '../cloud/fake-cloud.js';

const AGENT = 'claude-code:aaaa1111';
const NOW = new Date().toISOString();

const registering: Route[] = [
  ['POST /v1/machines', () => ok({ machine: { id: 'm-uuid' } })],
  ['POST /v1/agents', () => ok({ agent: { id: 'a-uuid' } })],
  ['PUT /v1/agents/a-uuid/endpoint', () => ok({ endpoint: {} })],
];

function message(content: string) {
  return {
    id: `msg-${content}`,
    senderAgentKey: 'codex:bbbb2222',
    taskKey: null,
    replyToMessageId: null,
    content,
    createdAt: NOW,
    deliveredAt: NOW,
  };
}

/** Above any pid a system hands out, so no process can ever hold it. */
const DEAD_PID = 2 ** 30;

function drainKeys(cloud: ReturnType<typeof fakeCloud>): string[] {
  return cloud.requests
    .filter((request) => request.path === '/v1/messages/drain')
    .map((request) => z.object({ drainKey: z.string() }).parse(request.body).drainKey);
}

function lastDrainKey(cloud: ReturnType<typeof fakeCloud>): string {
  return drainKeys(cloud).at(-1) ?? '';
}

describe('cloud inbox', () => {
  let repoRoot: string;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'concord-cloud-inbox-'));
  });

  function runtimeWith(fetch: CloudRuntime['fetch']): CloudRuntime {
    return {
      apiUrl: 'https://api.example.test',
      bearer: () => Promise.resolve('token'),
      machineKey: 'machine-1',
      projectKey: 'github.com/acme/app',
      repoRoot,
      checkoutRoot: repoRoot,
      fetch,
    };
  }

  /** A drain key left by a process that was killed before its answer arrived. */
  function leaveDrainBehind(agentKey: string): string {
    const dir = agentCachePath(repoRoot, agentKey).replace(/\.json$/, '.drains');
    const key = randomUUID();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${key}.${String(DEAD_PID)}`), '');
    return key;
  }

  it('works through the cloud on a linked machine, whatever the repository holds', () => {
    // A home of its own: never the developer's real sign-in.
    const env = { CONCORD_REPO_ROOT: repoRoot, HOME: mkdtempSync(join(tmpdir(), 'concord-home-')) };
    // A link file from before 0.17 no longer makes anything cloud...
    mkdirSync(join(repoRoot, '.concord'), { recursive: true });
    writeFileSync(
      join(repoRoot, '.concord', 'cloud.json'),
      JSON.stringify({ apiUrl: 'https://api.example.test', projectKey: 'github.com/acme/app' }),
    );
    expect(cloudAccess(repoRoot, {}, env).kind).toBe('local');
    // ...the machine's link does, and a local store does not undo it.
    writeCredentials(env, { apiUrl: 'https://api.example.test', apiKey: 'cc_test' });
    ensureMachineKey(env, () => 'machine-1');
    writeFileSync(join(repoRoot, '.concord', 'concord.db'), '');
    expect(cloudAccess(repoRoot, {}, env).kind).toBe('cloud');
  });

  it('drains for a hook in one request once the agent is known', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['POST /v1/messages/drain', () => ok({ messages: [message('hello')] })],
    ]);
    const runtime = runtimeWith(cloud.fetch);
    await drainFromCloud(runtime, AGENT, 'claude-code');
    cloud.requests.length = 0;

    const drained = await drainFromCloud(runtime, AGENT, 'claude-code');

    expect(drained.map((entry) => [entry.senderAgentId, entry.content])).toEqual([
      ['codex:bbbb2222', 'hello'],
    ]);
    expect(cloud.requests.map((request) => request.path)).toEqual(['/v1/messages/drain']);
  });

  it('retries a lost drain with the same key, so its batch is replayed, not lost', async () => {
    let attempts = 0;
    const cloud = fakeCloud([
      ...registering,
      [
        'POST /v1/messages/drain',
        () => {
          attempts += 1;
          return attempts === 1
            ? { status: 503, json: { error: 'busy' } }
            : ok({ messages: [message('kept')] });
        },
      ],
    ]);

    const drained = await drainFromCloud(runtimeWith(cloud.fetch), AGENT, 'claude-code');

    const keys = cloud.requests
      .filter((request) => request.path === '/v1/messages/drain')
      .map((request) => /"drainKey":"([^"]+)"/.exec(JSON.stringify(request.body))?.[1]);
    expect(drained.map((entry) => entry.content)).toEqual(['kept']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('watches by long-polling with a receiver lease, and releases it when done', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
      ['DELETE /v1/agents/a-uuid/endpoint/receiver', () => ({ status: 204, json: {} })],
      ['POST /v1/messages/drain', () => ok({ messages: [message('wake up')] })],
    ]);
    const emitted: DeliverableMessage[] = [];

    await watchCloud(runtimeWith(cloud.fetch), AGENT, 'claude-code', true, (messages) => {
      emitted.push(...messages);
    });

    expect(emitted.map((entry) => entry.content)).toEqual(['wake up']);
    const calls = cloud.requests.map((request) => `${request.method} ${request.path}`);
    expect(calls.slice(-3)).toEqual([
      'PUT /v1/agents/a-uuid/endpoint/receiver',
      'POST /v1/messages/drain',
      'DELETE /v1/agents/a-uuid/endpoint/receiver',
    ]);
    const drain = cloud.requests.find((request) => request.path === '/v1/messages/drain');
    expect(drain?.body).toMatchObject({ waitSeconds: 25 });
    const endpoint = cloud.requests.find(
      (request) => request.path === '/v1/agents/a-uuid/endpoint',
    );
    expect(JSON.stringify(endpoint?.body)).toContain('idle');
  });

  it('leaves the lease and watching state alone when another receiver took over', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
      ['DELETE /v1/agents/a-uuid/endpoint/receiver', () => ({ status: 204, json: {} })],
      ['POST /v1/messages/drain', () => ok({ messages: [message('wake up')] })],
    ]);
    const runtime = runtimeWith(cloud.fetch);

    await watchCloud(runtime, AGENT, 'claude-code', true, () => {
      // The session's monitor started while this fallback was draining: the
      // lease already changed hands before the fallback's teardown runs.
      updateAgentState(runtime, AGENT, { receiverOwner: 'monitor-token' });
    });

    const calls = cloud.requests.map((request) => `${request.method} ${request.path}`);
    expect(calls).not.toContain('DELETE /v1/agents/a-uuid/endpoint/receiver');
    expect(readAgentState(runtime, AGENT)?.receiverOwner).toBe('monitor-token');
  });

  it('keeps the state of the replacement when ownership changes while the DELETE is in flight', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
      ['DELETE /v1/agents/a-uuid/endpoint/receiver', () => ({ status: 204, json: {} })],
      ['POST /v1/messages/drain', () => ok({ messages: [message('wake up')] })],
    ]);
    // Hold the DELETE back until the test lets it land: the window in which
    // the real monitor renews the lease and rewrites its ownership.
    let deleteStarted = false;
    let answerDelete: (response: Response) => void = () => undefined;
    const heldFetch: CloudRuntime['fetch'] = (input, init) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        deleteStarted = true;
        return new Promise<Response>((resolve) => {
          answerDelete = resolve;
        });
      }
      return cloud.fetch(input, init);
    };
    const runtime = runtimeWith(heldFetch);
    const watchingUntil = Date.now() + 60_000;

    const watch = watchCloud(runtime, AGENT, 'claude-code', true, () => undefined);
    await vi.waitFor(() => {
      expect(deleteStarted).toBe(true);
    });
    // The monitor's renewal lands while the fallback's DELETE is in flight —
    // lease and watching ownership alike now read as the replacement's.
    updateAgentState(runtime, AGENT, {
      receiverOwner: 'monitor-token',
      watchingOwner: 'monitor-token',
      watchingUntil,
    });
    answerDelete(new Response(null, { status: 204 }));
    await watch;

    // The DELETE could not be called back, but the replacement's ownership
    // and watching state are not the falling back receiver's to erase.
    const state = readAgentState(runtime, AGENT);
    expect(state?.receiverOwner).toBe('monitor-token');
    expect(state?.watchingUntil).toBe(watchingUntil);
  });

  it('clears the watching state when a fallback took the lease but never the watching ownership', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
      ['DELETE /v1/agents/a-uuid/endpoint/receiver', () => ({ status: 204, json: {} })],
      ['POST /v1/messages/drain', () => ok({ messages: [message('wake up')] })],
    ]);
    const runtime = runtimeWith(cloud.fetch);

    await watchCloud(runtime, AGENT, 'claude-code', true, () => {
      // A fallback waiter renewed the shared lease while this monitor was
      // draining: receiverOwner changed hands, but the watching fields remain
      // the monitor's. If the lease check gated watchingUntil, this teardown
      // would leave it set and the next Stop would stand down into silence.
      updateAgentState(runtime, AGENT, { receiverOwner: 'fallback-token' });
    });

    const state = readAgentState(runtime, AGENT);
    expect(state?.receiverOwner).toBe('fallback-token');
    expect(state?.watchingOwner).toBeUndefined();
    expect(state?.watchingUntil).toBeUndefined();
    expect(watching(runtime, AGENT)).toBe(false);
  });

  it('lets the lease expire rather than releasing it under a live monitor', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
      ['DELETE /v1/agents/a-uuid/endpoint/receiver', () => ({ status: 204, json: {} })],
      ['POST /v1/messages/drain', () => ok({ messages: [message('wake up')] })],
    ]);
    const runtime = runtimeWith(cloud.fetch);
    const watchingUntil = Date.now() + 60_000;

    await watchCloud(
      runtime,
      AGENT,
      'claude-code',
      true,
      () => {
        // A monitor is alive — it wrote watchingUntil — but the owner entry
        // still reads as this fallback, the interleaving a clobbered cache
        // write or a mixed-version fleet can leave behind. The server-side
        // lease has no owner, so the fallback's DELETE could land after the
        // monitor's renewal and strip it: safer to let the lease expire.
        updateAgentState(runtime, AGENT, { watchingUntil });
      },
      { monitor: false, headStartMs: 0 },
    );

    const calls = cloud.requests.map((request) => `${request.method} ${request.path}`);
    expect(calls).not.toContain('DELETE /v1/agents/a-uuid/endpoint/receiver');
    expect(readAgentState(runtime, AGENT)?.watchingUntil).toBe(watchingUntil);
  });

  it('runs a fallback waiter without advertising it as the monitor', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
      ['DELETE /v1/agents/a-uuid/endpoint/receiver', () => ({ status: 204, json: {} })],
      ['POST /v1/messages/drain', () => ok({ messages: [message('wake up')] })],
    ]);
    const runtime = runtimeWith(cloud.fetch);
    let watchingDuring = true;

    await watchCloud(
      runtime,
      AGENT,
      'claude-code',
      true,
      () => {
        watchingDuring = watching(runtime, AGENT);
      },
      { monitor: false, headStartMs: 0 },
    );

    // It still receives — the receiver lease is renewed and released — but it
    // never claims the monitor's watchingUntil, so the next Stop arms a fresh
    // waiter instead of standing down into a delivery gap.
    expect(watchingDuring).toBe(false);
    expect(watching(runtime, AGENT)).toBe(false);
    expect(cloud.requests.map((request) => `${request.method} ${request.path}`)).toEqual(
      expect.arrayContaining([
        'PUT /v1/agents/a-uuid/endpoint/receiver',
        'DELETE /v1/agents/a-uuid/endpoint/receiver',
      ]),
    );
  });

  it('reports a link this machine cannot use, instead of falling back to local', () => {
    const env = { CONCORD_REPO_ROOT: repoRoot, HOME: mkdtempSync(join(tmpdir(), 'concord-home-')) };
    // A key must never travel in the clear, so this login cannot be used.
    writeCredentials(env, { apiUrl: 'http://api.example.test', apiKey: 'cc_test' });
    ensureMachineKey(env, () => 'machine-1');

    expect(cloudAccess(repoRoot, {}, env)).toMatchObject({ kind: 'unusable' });
  });

  it('keeps a running monitor’s idle reach, and its lease, when the session registers', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
    ]);
    const runtime = runtimeWith(cloud.fetch);
    await registerInCloud(runtime, AGENT, 'cursor', repoRoot);
    updateAgentState(runtime, AGENT, { watchingUntil: Date.now() + 60_000 });
    cloud.requests.length = 0;

    await registerInCloud(runtime, AGENT, 'cursor', repoRoot);

    expect(cloud.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'PUT /v1/agents/a-uuid/endpoint',
      'PUT /v1/agents/a-uuid/endpoint/receiver',
    ]);
    expect(JSON.stringify(cloud.requests[0]?.body)).toContain('idle');
  });

  it('keeps a drain key whose answer never came, and replays it on the next drain', async () => {
    let failing = true;
    const cloud = fakeCloud([
      ...registering,
      [
        'POST /v1/messages/drain',
        () =>
          failing ? { status: 503, json: { error: 'down' } } : ok({ messages: [message('late')] }),
      ],
    ]);
    const runtime = runtimeWith(cloud.fetch);

    await expect(drainFromCloud(runtime, AGENT, 'claude-code')).rejects.toMatchObject({
      status: 503,
    });
    failing = false;
    const drained = await drainFromCloud(runtime, AGENT, 'claude-code');

    const keys = cloud.requests
      .filter((request) => request.path === '/v1/messages/drain')
      .map((request) => /"drainKey":"([^"]+)"/.exec(JSON.stringify(request.body))?.[1]);
    expect(new Set(keys).size).toBe(1);
    expect(drained.map((entry) => entry.content)).toEqual(['late']);
    // Answered, so the next drain starts afresh.
    expect(takeDrainKey(runtime, AGENT).replay).toBe(false);
  });

  it('asks afresh when the key a dead session left behind replays an empty answer', async () => {
    const left = leaveDrainBehind(AGENT);
    const cloud = fakeCloud([
      ...registering,
      [
        'POST /v1/messages/drain',
        () => ok({ messages: lastDrainKey(cloud) === left ? [] : [message('waiting')] }),
      ],
    ]);

    const drained = await drainFromCloud(runtimeWith(cloud.fetch), AGENT, 'claude-code');

    // The old key's answer was settled before this message was sent, so it can
    // never carry it: stopping there tells the session it has no messages.
    expect(drained.map((entry) => entry.content)).toEqual(['waiting']);
    expect(drainKeys(cloud)).toEqual([left, expect.not.stringMatching(left)]);
    expect(takeDrainKey(runtimeWith(cloud.fetch), AGENT).replay).toBe(false);
  });

  it('works through every key dead sessions left behind', async () => {
    const left = [leaveDrainBehind(AGENT), leaveDrainBehind(AGENT)];
    const cloud = fakeCloud([
      ...registering,
      [
        'POST /v1/messages/drain',
        () => ok({ messages: left.includes(lastDrainKey(cloud)) ? [] : [message('waiting')] }),
      ],
    ]);

    const drained = await drainFromCloud(runtimeWith(cloud.fetch), AGENT, 'claude-code');

    expect(drained.map((entry) => entry.content)).toEqual(['waiting']);
    expect(drainKeys(cloud)).toHaveLength(3);
  });

  it('stops at a replay that still holds messages, leaving the rest for the next drain', async () => {
    leaveDrainBehind(AGENT);
    const cloud = fakeCloud([
      ...registering,
      ['POST /v1/messages/drain', () => ok({ messages: [message('lost batch')] })],
    ]);

    const drained = await drainFromCloud(runtimeWith(cloud.fetch), AGENT, 'claude-code');

    expect(drained.map((entry) => entry.content)).toEqual(['lost batch']);
    expect(drainKeys(cloud)).toHaveLength(1);
  });

  it('gives the Stop drain a head start over the fallback waiter armed beside it', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
      ['DELETE /v1/agents/a-uuid/endpoint/receiver', () => ({ status: 204, json: {} })],
      ['POST /v1/messages/drain', () => ok({ messages: [message('wake up')] })],
    ]);
    vi.useFakeTimers();
    try {
      let woke = false;
      const waiter = watchCloud(
        runtimeWith(cloud.fetch),
        AGENT,
        'claude-code',
        true,
        () => {
          woke = true;
        },
        { monitor: false },
      );
      await vi.advanceTimersByTimeAsync(FALLBACK_HEAD_START_MS - 1);
      // An app may close the session the moment Stop's hooks are done, taking
      // a message this waiter claimed with it.
      expect(cloud.requests).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await waiter;
      expect(woke).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stands a fallback waiter down, lease and all, once its session is gone', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['PUT /v1/agents/a-uuid/endpoint/receiver', () => ok({ receiverExpiresAt: NOW })],
      ['DELETE /v1/agents/a-uuid/endpoint/receiver', () => ({ status: 204, json: {} })],
    ]);
    let gone = false;
    // A long poll with nothing to say, until the waiter gives up on it.
    const polling: CloudRuntime['fetch'] = (input, init) => {
      if (!input.endsWith('/v1/messages/drain')) return cloud.fetch(input, init);
      gone = true;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    };

    await watchCloud(runtimeWith(polling), AGENT, 'claude-code', true, () => undefined, {
      monitor: false,
      headStartMs: 0,
      orphaned: () => gone,
    });

    expect(cloud.requests.map((request) => `${request.method} ${request.path}`)).toContain(
      'DELETE /v1/agents/a-uuid/endpoint/receiver',
    );
  });

  it('knows its client has ended, even while the shell it was started through lives on', () => {
    const shell = { pid: process.pid, name: '/bin/zsh' };
    const alive = { pid: process.pid, name: 'claude' };
    const ended = { pid: DEAD_PID, name: 'claude' };
    expect(clientGone([shell, alive])()).toBe(false);
    expect(clientGone([shell, ended])()).toBe(true);
    expect(clientGone([ended])()).toBe(true);
    // What started the client is no part of the session.
    expect(clientGone([alive, ended])()).toBe(false);
    expect(clientGone([])()).toBe(false);
  });

  it('advertises the endpoint when a hook drain is the first to register the session', async () => {
    const cloud = fakeCloud([
      ...registering,
      ['POST /v1/messages/drain', () => ok({ messages: [] })],
    ]);

    await drainFromCloud(runtimeWith(cloud.fetch), AGENT, 'claude-code');

    expect(cloud.requests.map((request) => `${request.method} ${request.path}`)).toContain(
      'PUT /v1/agents/a-uuid/endpoint',
    );
  });

  it('stops watching on a failure retrying cannot fix, such as a lapsed login', async () => {
    const cloud = fakeCloud(registering);
    const runtime: CloudRuntime = {
      ...runtimeWith(cloud.fetch),
      bearer: () => Promise.reject(new Error('Your Concord Cloud login has expired.')),
    };

    await expect(watchCloud(runtime, AGENT, 'claude-code', false, () => undefined)).rejects.toThrow(
      'login has expired',
    );
  });

  it('registers again when advertising a new registration failed', async () => {
    let failEndpoint = true;
    const cloud = fakeCloud([
      ['POST /v1/machines', () => ok({ machine: { id: 'm-uuid' } })],
      ['POST /v1/agents', () => ok({ agent: { id: 'a-uuid' } })],
      [
        'PUT /v1/agents/a-uuid/endpoint',
        () => (failEndpoint ? { status: 503, json: { error: 'down' } } : ok({ endpoint: {} })),
      ],
      ['POST /v1/messages/drain', () => ok({ messages: [] })],
    ]);
    const runtime = runtimeWith(cloud.fetch);

    await expect(drainFromCloud(runtime, AGENT, 'claude-code')).rejects.toMatchObject({
      status: 503,
    });
    failEndpoint = false;
    cloud.requests.length = 0;
    await drainFromCloud(runtime, AGENT, 'claude-code');

    expect(cloud.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /v1/machines',
      'POST /v1/agents',
      'PUT /v1/agents/a-uuid/endpoint',
      'POST /v1/messages/drain',
    ]);
  });

  it('keeps no ids from a registration it could not advertise', async () => {
    const cloud = fakeCloud([
      ['POST /v1/machines', () => ok({ machine: { id: 'm-uuid' } })],
      ['POST /v1/agents', () => ok({ agent: { id: 'a-uuid' } })],
      ['PUT /v1/agents/a-uuid/endpoint', () => ({ status: 503, json: { error: 'down' } })],
    ]);
    const runtime = runtimeWith(cloud.fetch);

    await expect(registerInCloud(runtime, AGENT, 'claude-code', repoRoot)).rejects.toMatchObject({
      status: 503,
    });

    expect(readAgentState(runtime, AGENT)).toBeUndefined();
  });

  it('gives a hook one deadline for everything, retries included', async () => {
    // A cloud that never answers until the request is abandoned.
    const hanging = (_input: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          // The timeout's own reason, so the drain sees a timeout and retries.
          const reason = z.instanceof(Error).safeParse(init.signal?.reason);
          reject(reason.success ? reason.data : new Error('aborted'));
        });
      });
    const runtime: CloudRuntime = { ...runtimeWith(hanging), deadline: Date.now() + 300 };
    const started = Date.now();

    await expect(drainFromCloud(runtime, AGENT, 'claude-code')).rejects.toThrow();

    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('holds a token refresh to the hook’s deadline too', async () => {
    const runtime: CloudRuntime = {
      ...runtimeWith(fakeCloud(registering).fetch),
      bearer: () => new Promise<string>(() => undefined),
      deadline: Date.now() + 200,
    };
    const started = Date.now();

    await expect(drainFromCloud(runtime, AGENT, 'claude-code')).rejects.toThrow('in time');

    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

describe('drainFromCloudCapped', () => {
  const measure = (entry: DeliverableMessage): number => entry.content.length;

  function runtimeWithFetch(fetch: CloudRuntime['fetch']): CloudRuntime {
    const repoRoot = mkdtempSync(join(tmpdir(), 'concord-capped-'));
    return {
      apiUrl: 'https://api.example.test',
      bearer: () => Promise.resolve('token'),
      machineKey: 'machine-1',
      projectKey: 'github.com/acme/app',
      repoRoot,
      checkoutRoot: repoRoot,
      fetch,
    };
  }

  it('claims only what fits and replays the overflow on the next drain', async () => {
    // The cloud replays the batch only while the key is reused; a fresh key
    // draws nothing once the batch was fully rendered.
    const batch = [message('aaaa'), message('bbbb'), message('cccc')];
    const keys: string[] = [];
    const holder: { cloud?: ReturnType<typeof fakeCloud> } = {};
    const cloud = fakeCloud([
      ...registering,
      [
        'POST /v1/messages/drain',
        () => {
          const key =
            /"drainKey":"([^"]+)"/.exec(
              JSON.stringify(holder.cloud?.requests.at(-1)?.body ?? {}),
            )?.[1] ?? '';
          const replay = keys.includes(key);
          if (!replay) keys.push(key);
          return ok({ messages: replay || keys.length === 1 ? batch : [] });
        },
      ],
    ]);
    holder.cloud = cloud;
    const runtime = runtimeWithFetch(cloud.fetch);

    const first = await drainFromCloudCapped(runtime, AGENT, 'cline', 10, measure);
    expect(first.map((entry) => entry.content)).toEqual(['aaaa', 'bbbb']);

    const second = await drainFromCloudCapped(runtime, AGENT, 'cline', 10, measure);
    expect(second.map((entry) => entry.content)).toEqual(['cccc']);

    const third = await drainFromCloudCapped(runtime, AGENT, 'cline', 10, measure);
    expect(third).toEqual([]);
    expect(keys).toHaveLength(2);
  });

  it('asks afresh when the batch left behind has nothing more to show', async () => {
    const replies = [[message('aaaa'), message('bbbb')], [message('aaaa')], [message('new')]];
    const cloud = fakeCloud([
      ...registering,
      ['POST /v1/messages/drain', () => ok({ messages: replies.shift() ?? [] })],
    ]);
    const runtime = runtimeWithFetch(cloud.fetch);

    const first = await drainFromCloudCapped(runtime, AGENT, 'cline', 5, measure);
    expect(first.map((entry) => entry.content)).toEqual(['aaaa']);

    // What this key still holds was shown already, so it says nothing about
    // what has been sent since.
    const second = await drainFromCloudCapped(runtime, AGENT, 'cline', 5, measure);
    expect(second.map((entry) => entry.content)).toEqual(['new']);
  });

  it('filters shown ids on the replayed batch but not after a requeue under a new key', async () => {
    const firstMessage = message('first');
    const secondMessage = message('second');
    const batch = [firstMessage, secondMessage];
    let drainCalls = 0;
    const cloud = fakeCloud([
      ...registering,
      [
        'POST /v1/messages/drain',
        () => {
          drainCalls += 1;
          if (drainCalls <= 2) return ok({ messages: batch });
          if (drainCalls === 3) return ok({ messages: [firstMessage] });
          return ok({ messages: [] });
        },
      ],
    ]);
    const runtime = runtimeWithFetch(cloud.fetch);

    const capped = await drainFromCloudCapped(runtime, AGENT, 'cline', 5, measure);
    expect(capped.map((entry) => entry.content)).toEqual(['first']);

    // A plain drain adopts the unfinished ticket and finishes it; the marker
    // carries the same drain key, so the already-shown id is not repeated.
    const finished = await drainFromCloud(runtime, AGENT, 'cline');
    expect(finished.map((entry) => entry.content)).toEqual(['second']);

    // The cloud requeues one id under a fresh drain key: stale shown state
    // from the old batch must not hide it.
    const requeued = await drainFromCloudCapped(runtime, AGENT, 'cline', 5, measure);
    expect(requeued.map((entry) => entry.content)).toEqual(['first']);

    const keys = cloud.requests
      .filter((request) => request.path === '/v1/messages/drain')
      .map((request) => /"drainKey":"([^"]+)"/.exec(JSON.stringify(request.body))?.[1]);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("keeps another key's shown progress when an overlapping drain finishes empty", async () => {
    // Two drains in flight never share one key. A second drain whose batch
    // comes back empty must not delete the first key's in-progress marker:
    // the overflow it records would render twice on the replay.
    const batch = [message('aaaa'), message('bbbb')];
    const keys: string[] = [];
    const cloud = fakeCloud([
      ...registering,
      [
        'POST /v1/messages/drain',
        () => {
          const key =
            /"drainKey":"([^"]+)"/.exec(JSON.stringify(cloud.requests.at(-1)?.body ?? {}))?.[1] ??
            '';
          const replay = keys.includes(key);
          if (!replay) keys.push(key);
          return ok({ messages: replay || keys.length === 1 ? batch : [] });
        },
      ],
    ]);
    const runtime = runtimeWithFetch(cloud.fetch);

    const first = await drainFromCloudCapped(runtime, AGENT, 'cline', 5, measure);
    expect(first.map((entry) => entry.content)).toEqual(['aaaa']);

    // Simulate the first drain's process still running: the ticket is not
    // adoptable, so the overlapping drain takes a fresh key and — the cloud
    // already drained the batch to the first key — answers empty.
    const drainsDir = agentCachePath(runtime.repoRoot, AGENT).replace(/\.json$/, '.drains');
    const ticketName = readdirSync(drainsDir)[0];
    expect(ticketName).toBeDefined();
    if (ticketName === undefined) return;
    const key = ticketName.split('.')[0];
    expect(key).toBeDefined();
    if (key === undefined) return;
    renameSync(join(drainsDir, ticketName), join(drainsDir, `${key}.${String(process.ppid)}`));

    const overlapping = await drainFromCloudCapped(runtime, AGENT, 'cline', 5, measure);
    expect(overlapping).toEqual([]);
    expect(keys).toHaveLength(2);

    // The first key's marker survived the empty drain finishing its own key.
    renameSync(
      join(drainsDir, `${key}.${String(process.ppid)}`),
      join(drainsDir, `${key}.${String(process.pid)}`),
    );
    const replayed = await drainFromCloudCapped(runtime, AGENT, 'cline', 10, measure);
    expect(replayed.map((entry) => entry.content)).toEqual(['bbbb']);
  });

  it('delivers an oversized first message alone rather than dropping it', async () => {
    const batch = [message('x'.repeat(100))];
    const cloud = fakeCloud([
      ...registering,
      ['POST /v1/messages/drain', () => ok({ messages: batch })],
    ]);
    const runtime = runtimeWithFetch(cloud.fetch);

    const drained = await drainFromCloudCapped(runtime, AGENT, 'cline', 10, measure);
    expect(drained).toHaveLength(1);
  });
});
