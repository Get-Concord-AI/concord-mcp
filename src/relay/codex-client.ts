import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { type ClientRequestArgs } from 'node:http';
import { Duplex } from 'node:stream';

import WsWebSocket, { type RawData } from 'ws';
import { z } from 'zod';

import { VERSION } from '../version.js';
import { parseCodexNotification, type CodexNotification } from './codex-notifications.js';

const responseSchema = z
  .object({
    id: z.number(),
    result: z.unknown().optional(),
    error: z.object({ message: z.string() }).loose().optional(),
  })
  .loose();

const loadedThreadsSchema = z
  .object({ data: z.array(z.string()), nextCursor: z.string().nullish() })
  .loose();

const DEFAULT_INITIALIZE_TIMEOUT_MS = 10_000;

/**
 * How often to ping the proxy. `codex app-server proxy` outlives the server it
 * relays to and only notices that server is gone when asked to write to it.
 */
const PROXY_PING_MS = 15_000;

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

interface RpcSocket {
  send(data: string): void;
  close(): void;
}

function bufferFromChunk(chunk: string | Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (typeof chunk === 'string') return Buffer.from(chunk);
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  return Buffer.concat(chunk);
}

function rawText(data: RawData): string | undefined {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return undefined;
}

/** Stdio duplex for the WebSocket handshake: reads `child.stdout`, writes `child.stdin`. */
function proxyStdio(child: ChildProcessWithoutNullStreams): Duplex {
  const stream = new Duplex({
    read() {
      child.stdout.resume();
    },
    write(chunk, encoding, callback) {
      if (typeof chunk === 'string') {
        child.stdin.write(chunk, encoding, callback);
        return;
      }
      if (Buffer.isBuffer(chunk) || chunk instanceof ArrayBuffer) {
        child.stdin.write(bufferFromChunk(chunk), callback);
        return;
      }
      if (Array.isArray(chunk)) {
        const parts: Buffer[] = [];
        for (const part of chunk) {
          if (!Buffer.isBuffer(part)) {
            callback(new Error('Unexpected Codex proxy write.'));
            return;
          }
          parts.push(part);
        }
        child.stdin.write(bufferFromChunk(parts), callback);
        return;
      }
      callback(new Error('Unexpected Codex proxy write.'));
    },
  });
  child.stdout.on('data', (chunk) => {
    if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) return;
    const buffer = bufferFromChunk(chunk);
    if (!stream.push(buffer)) child.stdout.pause();
  });
  child.stdout.on('end', () => {
    stream.push(null);
  });
  child.stdout.on('error', (error: Error) => {
    stream.destroy(error);
  });
  child.stdin.on('error', (error: Error) => {
    stream.destroy(error);
  });
  return stream;
}

/** WebSocket client for the Codex app-server, over the stdio proxy or a ws:// URL. */
export class CodexDaemonClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private socket: RpcSocket | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private activeTurnId: string | undefined;
  private readonly listeners: ((notification: CodexNotification) => void)[] = [];
  private readonly disconnectListeners: (() => void)[] = [];
  private closing = false;
  private disconnected = false;

  constructor(
    private readonly command = 'codex',
    private readonly args: readonly string[] = ['app-server', 'proxy'],
    private readonly remoteUrl = process.env['CONCORD_CODEX_APP_SERVER_URL'],
    private readonly initializeTimeoutMs = DEFAULT_INITIALIZE_TIMEOUT_MS,
  ) {}

  currentTurnId(): string | undefined {
    return this.activeTurnId;
  }

  /** Receive every app-server notification (item and turn events). */
  onNotification(listener: (notification: CodexNotification) => void): void {
    this.listeners.push(listener);
  }

  /**
   * Called once when an established app-server connection ends without
   * {@link close}: the app-server exited or dropped the socket. A listener
   * added after that has happened is called right away.
   */
  onDisconnect(listener: () => void): void {
    if (this.disconnected) {
      queueMicrotask(listener);
      return;
    }
    this.disconnectListeners.push(listener);
  }

  async connect(): Promise<void> {
    if (this.child !== undefined || this.socket !== undefined) return;
    if (this.remoteUrl !== undefined && this.remoteUrl !== '') {
      await this.connectSocket(this.remoteUrl);
    } else {
      await this.connectProxy();
    }
    await this.request(
      'initialize',
      {
        clientInfo: { name: 'concord', title: 'Concord', version: VERSION },
        capabilities: { experimentalApi: true },
      },
      this.initializeTimeoutMs,
    );
    this.notify('initialized', {});
  }

  /**
   * Join a thread this app-server already has open, or disconnect and throw.
   *
   * Codex lets one process write a thread. A thread open here is safe to join,
   * whichever app shows it and whether it is new or resumed: its turns run in
   * the one process that writes it. Any other thread belongs to another
   * process, such as an app running its own `codex app-server`. Resuming that
   * one would at best be refused and at worst take it over.
   */
  async resumeThread(threadId: string): Promise<void> {
    try {
      if (!(await this.hasOpenThread(threadId))) {
        throw new Error(
          `Codex thread ${threadId} is not open in this app-server; another process runs it. ` +
            'Concord delivers to it through its hooks instead.',
        );
      }
      await this.request('thread/resume', { threadId, excludeTurns: true });
    } catch (error) {
      // Otherwise the open connection keeps a host that serves nothing running.
      this.close();
      throw error;
    }
  }

  private async hasOpenThread(threadId: string): Promise<boolean> {
    let cursor: string | undefined;
    do {
      const page = loadedThreadsSchema.parse(
        await this.request('thread/loaded/list', cursor === undefined ? {} : { cursor }),
      );
      if (page.data.includes(threadId)) return true;
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return false;
  }

  request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    if (this.child === undefined && this.socket === undefined) {
      return Promise.reject(new Error('Codex app-server is not connected.'));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject };
      if (timeoutMs !== undefined) {
        pending.timer = setTimeout(() => {
          this.failPending(id, this.timeoutError(timeoutMs));
        }, timeoutMs);
      }
      this.pending.set(id, pending);
      this.send({ id, method, params });
    });
  }

  close(): void {
    this.closing = true;
    this.child?.kill();
    this.socket?.close();
    this.child = undefined;
    this.socket = undefined;
  }

  private timeoutError(timeoutMs: number): Error {
    const target = [this.command, ...this.args].join(' ');
    return new Error(
      `Codex app-server initialize timed out after ${String(timeoutMs)}ms (${target}).`,
    );
  }

  private handshakeTimeoutError(timeoutMs: number): Error {
    const target = [this.command, ...this.args].join(' ');
    return new Error(
      `Codex app-server WebSocket handshake timed out after ${String(timeoutMs)}ms (${target}).`,
    );
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ method, params });
  }

  private send(message: Record<string, unknown>): void {
    this.socket?.send(JSON.stringify(message));
  }

  private async connectSocket(url: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url);
      const fail = (): void => {
        reject(new Error(`Unable to connect to Codex app-server at ${url}.`));
      };
      socket.addEventListener(
        'open',
        () => {
          this.socket = socket;
          resolve();
        },
        { once: true },
      );
      socket.addEventListener('error', fail, { once: true });
      socket.addEventListener('message', (event) => {
        if (typeof event.data === 'string') this.onFrame(event.data);
      });
      socket.addEventListener('close', () => {
        this.lost(new Error('Codex app-server WebSocket closed.'));
      });
    });
  }

  private connectProxy(): Promise<void> {
    const child = spawn(this.command, [...this.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stderr.resume();
    child.once('error', (error) => {
      this.failAll(error);
    });
    child.once('exit', (code) => {
      this.lost(new Error(`Codex app-server exited (${String(code)}).`));
    });
    const stream = proxyStdio(child);
    const options: ClientRequestArgs = {
      createConnection: () => stream,
    };
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(this.handshakeTimeoutError(this.initializeTimeoutMs));
        this.close();
      }, this.initializeTimeoutMs);
      const socket = new WsWebSocket('ws://127.0.0.1', {
        ...options,
        perMessageDeflate: false,
      });
      socket.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = socket;
        const pinging = setInterval(() => {
          if (socket.readyState === WsWebSocket.OPEN) socket.ping();
        }, PROXY_PING_MS);
        pinging.unref();
        socket.once('close', () => {
          clearInterval(pinging);
        });
        resolve();
      });
      socket.once('error', (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
        this.close();
      });
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const text = rawText(data);
        if (text !== undefined) this.onFrame(text);
      });
      socket.on('close', () => {
        this.lost(new Error('Codex app-server WebSocket closed.'));
      });
    });
  }

  private onFrame(frame: string): void {
    let value: unknown;
    try {
      value = JSON.parse(frame);
    } catch {
      return;
    }
    const response = responseSchema.safeParse(value);
    if (response.success) {
      const pending = this.pending.get(response.data.id);
      if (pending === undefined) return;
      this.dropPending(response.data.id, pending);
      if (response.data.error !== undefined) pending.reject(new Error(response.data.error.message));
      else pending.resolve(response.data.result);
      return;
    }
    const notification = parseCodexNotification(value);
    if (notification === undefined) return;
    for (const listener of this.listeners) listener(notification);
    if (notification.method === 'turn/started') this.activeTurnId = notification.turn.id;
    if (notification.method === 'turn/completed' && this.activeTurnId === notification.turn.id) {
      this.activeTurnId = undefined;
    }
  }

  private failPending(id: number, error: Error): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.dropPending(id, pending);
    pending.reject(error);
    this.close();
  }

  private dropPending(id: number, pending: PendingRequest): void {
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    this.pending.delete(id);
  }

  private lost(error: Error): void {
    const connected = this.child !== undefined || this.socket !== undefined;
    const child = this.child;
    this.failAll(error);
    if (!connected || this.closing) return;
    // failAll() drops the handle; a stdio proxy still waiting on stdin would
    // otherwise keep the process alive after the relay stops.
    child?.kill();
    this.closing = true;
    this.disconnected = true;
    for (const listener of this.disconnectListeners) listener();
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.dropPending(id, pending);
      pending.reject(error);
    }
    this.child = undefined;
    this.socket = undefined;
  }
}
