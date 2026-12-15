import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import * as liveIdentity from '../../src/cli/live-identity.js';

import { observeInboxHook } from '../../src/cli/commands/inbox-hook.js';
import { registerPullEndpoint, heartbeatReceiver } from '../../src/cli/commands/inbox.js';
import { monitorCapabilityFor, receiverActive } from '../../src/domain/delivery.js';
import { runDoctor } from '../../src/cli/commands/doctor.js';
import { localSessionLines } from '../../src/cli/commands/doctor-sessions.js';
import {
  claimWaiter,
  defaultWaiterDir,
  standDownWhenSuperseded,
  waiterActive,
} from '../../src/cli/commands/inbox-rewake.js';
import {
  hookFailureSummary,
  keepSessionVersion,
  recordActiveSessionVersion,
  recordHookFailure,
  recordSessionVersion,
  sessionVersion,
} from '../../src/config/session-diagnostics.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { VERSION } from '../../src/version.js';

describe('doctor session health', () => {
  it('reports only present sessions and does not register an unknown identity', () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-home-'));
    const env = { HOME: home, USERPROFILE: home };
    const db = openDatabase(':memory:');
    try {
      const repos = createRepositories(db);
      const now = Date.now();
      repos.agents.upsert({ agentId: 'test:present', kind: 'test' }, new Date(now).toISOString());
      repos.agents.upsert(
        { agentId: 'test:gone', kind: 'test' },
        new Date(now - 3600000).toISOString(),
      );
      registerPullEndpoint(
        repos,
        'test:present',
        'claude-code',
        now,
        monitorCapabilityFor('claude-code'),
      );
      const lines = localSessionLines(repos, env, now).join('\n');
      expect(lines).toContain('test:present');
      expect(lines).not.toContain('test:gone');
      expect(lines).toContain('wakeable no');
      const current = localSessionLines(
        repos,
        { ...env, CONCORD_AGENT_ID: 'test:present' },
        now,
      ).join('\n');
      expect(current).toContain('claimed      no');
      expect(current).toContain('call start_work');
      const missing = localSessionLines(
        repos,
        { ...env, CONCORD_AGENT_ID: 'test:missing' },
        now,
      ).join('\n');
      expect(missing).toContain('registered   no');
      expect(repos.agents.get('test:missing')).toBeUndefined();
      recordSessionVersion('test:present', env, 'hook');
      expect(localSessionLines(repos, env, now).join('\n')).toContain(
        `version ${VERSION} (hook; server version unknown)`,
      );
      recordSessionVersion('test:present', env);
      expect(localSessionLines(repos, env, now).join('\n')).toContain(`version ${VERSION}`);
      const versionFile = join(
        home,
        '.concord',
        'diagnostics',
        createHash('sha256').update('test:present').digest('hex') + '.version',
      );
      writeFileSync(versionFile, '0.0.1');
      expect(localSessionLines(repos, env, now).join('\n')).toContain(
        `0.0.1 (mismatch: CLI ${VERSION}`,
      );
      const claim = claimWaiter('test:present', 'token-1', defaultWaiterDir(env));
      expect(waiterActive('test:present', defaultWaiterDir(env))).toBe(false);
      const cancel = standDownWhenSuperseded(claim, () => undefined);
      try {
        expect(
          localSessionLines(repos, { ...env, CONCORD_AGENT_ID: 'test:present' }).join('\n'),
        ).toContain('wakeable     yes');
        expect(waiterActive('test:present', defaultWaiterDir(env), Date.now() + 6000)).toBe(false);
        expect(receiverActive(repos.agentEndpoints.getByAgent('test:present'))).toBe(false);
      } finally {
        cancel();
      }
      expect(waiterActive('test:present', defaultWaiterDir(env))).toBe(false);
      heartbeatReceiver(repos, 'test:present', 1000, 'monitor');
      expect(localSessionLines(repos, env).join('\n')).toContain('registered   claimed no');
      expect(
        localSessionLines(repos, { ...env, CONCORD_AGENT_ID: 'test:present' }).join('\n'),
      ).toContain('wakeable     yes');
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('lists a session that can still be woken after a long idle', () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-idle-'));
    const env = { HOME: home, USERPROFILE: home };
    const db = openDatabase(':memory:');
    try {
      const repos = createRepositories(db);
      const now = Date.now();
      for (const agentId of ['codex:hosted', 'codex:closed']) {
        repos.agents.upsert({ agentId, kind: 'codex' }, new Date(now - 3 * 3600_000).toISOString());
      }
      repos.agentEndpoints.upsert({
        endpointId: 'host',
        agentId: 'codex:hosted',
        provider: 'codex',
        transport: 'local-ipc',
        capabilities: ['local-ipc', 'inject', 'idle'],
        address: 'unused',
        credentialHash: 'unused',
        expiresAt: new Date(now + 60_000).toISOString(),
      });
      const lines = localSessionLines(repos, env, now).join('\n');
      expect(lines).toMatch(/codex:hosted .*wakeable {3}version/u);
      expect(lines).not.toContain('codex:closed');
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('drops the recorded versions of long-gone sessions', () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-versions-'));
    const env = { HOME: home, USERPROFILE: home };
    const dir = join(home, '.concord', 'diagnostics');
    try {
      recordSessionVersion('test:old', env);
      recordSessionVersion('test:old', env, 'hook');
      const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      const old = readdirSync(dir);
      expect(old).toHaveLength(2);
      for (const name of old) utimesSync(join(dir, name), longAgo, longAgo);
      recordSessionVersion('test:new', env);
      expect(readdirSync(dir)).toHaveLength(1);
      expect(old).not.toContain(readdirSync(dir)[0]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps the version of a session that is still running', () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-running-'));
    const env = { HOME: home, USERPROFILE: home };
    const dir = join(home, '.concord', 'diagnostics');
    vi.useFakeTimers();
    try {
      keepSessionVersion('test:running', env);
      expect(vi.getTimerCount()).toBe(1);
      const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      for (const name of readdirSync(dir)) utimesSync(join(dir, name), longAgo, longAgo);
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      recordSessionVersion('test:new', env);
      expect(sessionVersion('test:running', env)).toBe(VERSION);
    } finally {
      vi.useRealTimers();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refreshes a shared server session only while it is used, without a timer', () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-shared-'));
    const env = { HOME: home, USERPROFILE: home };
    const dir = join(home, '.concord', 'diagnostics');
    const now = Date.now();
    vi.useFakeTimers();
    try {
      recordActiveSessionVersion('opencode:one', env, now);
      expect(vi.getTimerCount()).toBe(0);
      rmSync(dir, { recursive: true });
      recordActiveSessionVersion('opencode:one', env, now + 1000);
      expect(sessionVersion('opencode:one', env)).toBeUndefined();
      recordActiveSessionVersion('opencode:one', env, now + 24 * 60 * 60 * 1000);
      expect(sessionVersion('opencode:one', env)).toBe(VERSION);
    } finally {
      vi.useRealTimers();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('follows the live session after a resume', () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-live-'));
    const env = { HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: 'old-session' };
    const db = openDatabase(':memory:');
    try {
      const repos = createRepositories(db);
      const live = vi
        .spyOn(liveIdentity, 'resolveLiveAgent')
        .mockReturnValue({ agentId: 'claude-code:resumed', drifted: true });
      repos.agents.upsert({ agentId: 'claude-code:resumed', kind: 'claude-code' });
      const lines = localSessionLines(repos, env, Date.now(), home).join('\n');
      expect(live).toHaveBeenCalledOnce();
      expect(lines).toContain('registered   yes    claude-code:resumed');
    } finally {
      vi.restoreAllMocks();
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reuses one signal file across waiters that die without cleaning up', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-waiters-'));
    try {
      const first = claimWaiter('test:agent', 'token-1', dir);
      first.beat();
      const second = claimWaiter('test:agent', 'token-2', dir);
      expect(waiterActive('test:agent', dir)).toBe(false);
      second.beat();
      first.clearSignal();
      expect(waiterActive('test:agent', dir)).toBe(true);
      expect(readdirSync(dir).filter((file) => file.endsWith('.live'))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not create a workspace while inspecting an unused project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-project-'));
    try {
      const output = await runDoctor(dir, {
        HOME: join(dir, 'home'),
        PATH: '',
        CONCORD_REPO_ROOT: dir,
      });
      expect(output).toContain('store        missing');
      expect(existsSync(join(dir, '.concord'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a failed observation hook in the doctor report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-hook-'));
    const env = {
      HOME: join(dir, 'home'),
      USERPROFILE: join(dir, 'home'),
      CONCORD_REPO_ROOT: dir,
      PATH: '',
      CONCORD_AGENT_ID: 'test:hook',
    };
    mkdirSync(join(dir, '.concord'));
    writeFileSync(join(dir, '.concord', 'concord.db'), 'not a database');
    await observeInboxHook('{}', { provider: 'claude-code' }, env, dir);
    expect(await runDoctor(dir, env)).toContain('24h): 1; last error: Database error');
    // Not removed: Windows cannot delete a database whose failed open still holds it.
  });

  it('counts recent failures without retaining the raw error', () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-home-'));
    const env = { HOME: home, USERPROFILE: home };
    try {
      const now = Date.now();
      recordHookFailure('database issue', env, now - 86400001);
      recordHookFailure('database issue', env, now - 1000);
      recordHookFailure('schema version mismatch with private payload', env, now);
      const summary = hookFailureSummary(env, now);
      expect(summary).toContain('24h): 2');
      expect(summary).toContain('last error: Store schema or version mismatch');
      expect(summary).not.toContain('private payload');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
