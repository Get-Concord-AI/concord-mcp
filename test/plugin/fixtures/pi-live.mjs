import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [home, mode] = process.argv.slice(2);
const lib = join(home, 'lib');
const dist = join(lib, 'dist');
const extension = join(lib, 'plugin/pi/concord-relay');
cpSync(new URL('../../../plugin/pi/concord-relay/', import.meta.url), extension, {
  recursive: true,
});
mkdirSync(join(home, 'node'));
symlinkSync(
  dirname(process.execPath),
  join(home, 'node/bin'),
  process.platform === 'win32' ? 'junction' : 'dir',
);
writeFileSync(
  join(lib, 'standalone.json'),
  JSON.stringify({ binDir: join(home, 'bin'), installDir: home }),
);
mkdirSync(join(dist, 'cli'), { recursive: true });
writeFileSync(join(dist, 'index.js'), 'process.stdout.write(process.env.CONCORD_PI_SESSION_ID);');
writeFileSync(
  join(dist, 'cli/index.js'),
  `
  const { appendFileSync } = require('node:fs');
  const id = process.env.CONCORD_PI_SESSION_ID;
  process.on('disconnect', () => {
    console.log('[concord from old] late ' + id);
    // Simulate a watcher stuck after the IPC channel closes. The fallback bounds a failing test.
    if (id === 'stuck') setTimeout(() => {}, 6000);
  });
  process.on('exit', () => appendFileSync('stopped', id + '\\n'));
  console.log('watcher diagnostic');
  console.log('[concord from peer] hello ' + id);
`,
);

const { default: concord } = await import(pathToFileURL(join(extension, 'index.js')).href);
const handlers = new Map();
const deliveries = [];
const events = new EventEmitter();
concord({
  on: (name, handler) => handlers.set(name, handler),
  registerMcpServer: (name, config) => {
    assert.equal(name, 'concord');
    if (config.env.CONCORD_PI_SESSION_ID === 'next') {
      assert.equal(readFileSync(join(home, 'stopped'), 'utf8').trim(), 'first');
    }
    const session = execFileSync(config.command, config.args, {
      env: { ...process.env, ...config.env },
      cwd: config.cwd,
      encoding: 'utf8',
    });
    assert.equal(session, config.env.CONCORD_PI_SESSION_ID);
  },
  sendMessage: (message, options) => {
    deliveries.push({ message, options });
    events.emit('delivery');
  },
});

async function start(session) {
  const received = once(events, 'delivery');
  await handlers.get('session_start')(
    {},
    {
      mode,
      cwd: home,
      sessionManager: { getSessionId: () => session },
      ui: {
        notify: (message) => {
          throw new Error(message);
        },
      },
    },
  );
  await received;
}
await start('first');
await start('next');
await handlers.get('session_shutdown')();
assert.deepEqual(readFileSync(join(home, 'stopped'), 'utf8').trim().split('\n'), ['first', 'next']);
assert.deepEqual(
  deliveries,
  ['first', 'next'].map((id) => ({
    message: {
      customType: 'concord-peer',
      content: '[concord from peer] hello ' + id,
      display: true,
    },
    options: { deliverAs: 'steer', triggerTurn: true },
  })),
);
if (mode === 'rpc') {
  await start('stuck');
  await handlers.get('session_shutdown')();
  // The child handle keeps this fixture alive until the watcher has actually exited.
  process.once('beforeExit', () => {
    assert.deepEqual(readFileSync(join(home, 'stopped'), 'utf8').trim().split('\n'), [
      'first',
      'next',
    ]);
  });
}
