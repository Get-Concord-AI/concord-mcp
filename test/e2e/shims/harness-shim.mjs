#!/usr/bin/env node
/**
 * Stand-in for a coding harness's executable inside the e2e sandbox.
 *
 * `concord setup` and the Codex host shell out to the real harness binaries
 * (`claude --version`, `codex app-server daemon start`, `grok plugin install`).
 * This shim answers those calls with the verified minimum version so setup
 * installs every adapter, records each call, and plays a Codex app-server so
 * the managed controller's `turn/start` and `turn/steer` can be observed.
 *
 * Usage: harness-shim.mjs <harness> [args...]. Everything is recorded under
 * $CONCORD_E2E_SHIM_DIR.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Duplex } from 'node:stream';

import { WebSocketServer } from 'ws';

const VERSIONS = {
  claude: '2.1.105 (Claude Code)',
  codex: 'codex-cli 0.147.0',
  cursor: '3.0.0',
  grok: 'grok 1.0.0',
  goose: '1.52.0',
  agy: '1.0.0',
  copilot: 'GitHub Copilot CLI 1.0.101.',
};

const [harness = 'unknown', ...args] = process.argv.slice(2);
const shimDir = process.env.CONCORD_E2E_SHIM_DIR ?? process.cwd();
mkdirSync(shimDir, { recursive: true });

function record(file, entry) {
  appendFileSync(join(shimDir, file), `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
}

record('calls.jsonl', { harness, args });

function grokPlugins() {
  const path = join(shimDir, 'grok-plugins.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
}

function saveGrokPlugins(plugins) {
  writeFileSync(join(shimDir, 'grok-plugins.json'), JSON.stringify(plugins));
}

function messageText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return undefined;
}

/**
 * WebSocket app-server over stdio. `ws` answers the upgrade with
 * Sec-WebSocket-Accept for GUID 258EAFA5-E914-47DA-95CA-C5AB0DC85B11, the
 * same constant its client uses. Requests are still recorded as JSON lines.
 */
function codexAppServer() {
  const modePath = join(shimDir, 'codex-mode');
  const mode = existsSync(modePath) ? readFileSync(modePath, 'utf8').trim() : 'idle';
  if (mode === 'down') {
    process.stderr.write('codex app-server unavailable (e2e shim)\n');
    process.exit(1);
  }
  let turn = 0;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const duplex = new Duplex({
    read() {
      process.stdin.resume();
    },
    write(chunk, encoding, callback) {
      process.stdout.write(chunk, encoding, callback);
    },
  });
  let header = Buffer.alloc(0);
  const onHeader = (chunk) => {
    header = Buffer.concat([header, chunk]);
    const end = header.indexOf('\r\n\r\n');
    if (end < 0) return;
    const text = header.subarray(0, end).toString('utf8');
    const rest = header.subarray(end + 4);
    process.stdin.off('data', onHeader);
    const headers = {};
    for (const line of text.split('\r\n').slice(1)) {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    process.stdin.on('data', (next) => {
      if (!duplex.push(next)) process.stdin.pause();
    });
    wss.handleUpgrade({ method: 'GET', httpVersion: '1.1', headers }, duplex, rest, (ws) => {
      ws.on('message', (data) => {
        const raw = messageText(data);
        if (raw === undefined) return;
        let frame;
        try {
          frame = JSON.parse(raw);
        } catch {
          return;
        }
        record('codex-app-server.jsonl', { method: frame.method, params: frame.params ?? null });
        if (frame.id === undefined) return;
        let result = {};
        if (frame.method === 'turn/start') {
          turn += 1;
          result = { turn: { id: `turn-${String(turn)}` } };
        }
        // Threads sessions under test opened here; an app's own server has others.
        if (frame.method === 'thread/loaded/list') {
          const openPath = join(shimDir, 'codex-open-threads');
          const open = existsSync(openPath) ? readFileSync(openPath, 'utf8') : '';
          result = { data: open.split('\n').filter(Boolean), nextCursor: null };
        }
        if (frame.method === 'turn/steer')
          result = { turnId: frame.params?.expectedTurnId ?? null };
        ws.send(JSON.stringify({ id: frame.id, result }));
        // A busy session has a turn in flight, so the controller steers it.
        if (frame.method === 'thread/resume' && mode === 'busy') {
          const started = { method: 'turn/started', params: { turn: { id: 'turn-active' } } };
          ws.send(JSON.stringify(started));
        }
      });
    });
  };
  process.stdin.on('data', onHeader);
}

if (args[0] === '--version') {
  process.stdout.write(`${VERSIONS[harness] ?? '0.0.0'}\n`);
} else if (harness === 'codex' && args[0] === 'app-server' && args[1] === 'proxy') {
  codexAppServer();
} else if (harness === 'grok' && args[0] === 'plugin') {
  const plugins = grokPlugins();
  if (args[1] === 'list') {
    process.stdout.write(`${JSON.stringify(plugins)}\n`);
  } else if (args[1] === 'install' && args[2] !== undefined) {
    saveGrokPlugins([
      ...plugins.filter((plugin) => plugin.name !== 'concord-relay'),
      { name: 'concord-relay', source: args[2], enabled: true },
    ]);
  } else if (args[1] === 'uninstall') {
    saveGrokPlugins(plugins.filter((plugin) => plugin.name !== args[2]));
  }
}
// Anything else (daemon bootstrap/start/version, …) succeeds silently.
