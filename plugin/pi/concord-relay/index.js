import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const dist = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), '../../../dist');

// install.sh ships a matching Node alongside lib; the launcher does not put it on PATH.
const node = existsSync(resolve(dist, '../standalone.json'))
  ? resolve(dist, '../../node/bin/node')
  : 'node';

export default function concord(pi) {
  let watcher;
  let activeSession;
  async function stopWatcher() {
    const child = watcher;
    watcher = undefined;
    activeSession = undefined;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((done) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        done();
      }, 2_000);
      child.once('exit', () => {
        clearTimeout(timer);
        done();
      });
      if (child.connected) child.disconnect();
    });
  }
  pi.on('session_start', async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (activeSession === sessionId) return;
    await stopWatcher();
    activeSession = sessionId;
    const env = {
      CONCORD_AGENT_KIND: 'pi',
      CONCORD_AGENT_ID: '',
      CONCORD_REPO_ROOT: '',
      DEVIN_PROJECT_DIR: '',
      CLAUDE_PROJECT_DIR: '',
      CONCORD_PI_SESSION_ID: sessionId,
    };
    pi.registerMcpServer('concord', {
      command: node,
      args: [resolve(dist, 'index.js')],
      cwd: ctx.cwd,
      env,
      exposure: 'direct',
    });
    if (ctx.mode !== 'tui' && ctx.mode !== 'rpc') return;
    const child = spawn(
      node,
      [resolve(dist, 'cli/index.js'), 'inbox', 'watch', '--provider', 'pi'],
      {
        cwd: ctx.cwd,
        env: { ...process.env, ...env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      },
    );
    watcher = child;
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      if (watcher !== child || !line.startsWith('[concord from ')) return;
      pi.sendMessage(
        { customType: 'concord-peer', content: line, display: true },
        { deliverAs: 'steer', triggerTurn: true },
      );
    });
    child.on('error', (error) =>
      ctx.ui.notify(`Concord inbox monitor failed: ${error.message}`, 'error'),
    );
    child.on('close', (code) => {
      if (watcher === child && code)
        ctx.ui.notify(`Concord inbox monitor exited with code ${code}.`, 'error');
    });
  });
  pi.on('session_shutdown', stopWatcher);
}
