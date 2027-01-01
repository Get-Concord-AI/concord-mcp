import type { Command } from '@commander-js/extra-typings';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnCommand, stopCommand } from '../../install/spawn-command.js';

import { z } from 'zod';

import { resolveRepoRoot } from '../../config/paths.js';
import { readUserConfig } from '../../config/user-config.js';
import { harnessNames } from '../../domain/harness-config.js';
import { ensureHarnessAdapter } from '../../install/adapters/self-heal.js';
import { ensureAgentRegistered } from '../../tools/register-agent.js';
import { relayAddress } from '../../relay/address.js';
import { CodexAppServerAdapter } from '../../relay/adapters.js';
import { CodexDaemonClient } from '../../relay/codex-client.js';
import { CodexReadTracker } from '../../relay/codex-read-tracker.js';
import { sessionKey } from '../../domain/receipts.js';
import { startAgentRelay } from '../../relay/server.js';
import {
  executablePath,
  installGlobalAdapters,
  renderAdapterReport,
  statusGlobalAdapters,
  uninstallGlobalAdapters,
} from '../../install/adapters/index.js';
import { availablePort } from '../local-port.js';
import { hostCodexInCloud } from './cloud-codex.js';
import { codexThreadHostable } from '../embedding-host.js';
import {
  copilotServerAddress,
  hostCopilot,
  hostCopilotInCloud,
  launchCopilot,
} from './copilot-adapter.js';
import { launchGemini } from './gemini-adapter.js';
import { cloudAccess } from './cloud-inbox.js';
import { reportMissingHarnessCli } from './missing-harness-cli.js';
import { configureOpenHandsRequest } from '../../install/openhands-config.js';

async function hostCodex(agentId: string, threadId: string): Promise<void> {
  const context = await import('../context.js').then((module) => module.openContext(process.cwd()));
  ensureAgentRegistered(context.repos, { agentId, kind: 'codex' }, context.repoRoot);
  const client = new CodexDaemonClient();
  // Read receipts: the model answered, or the turn completed, with a pushed message as input.
  const session = sessionKey(threadId);
  const reads = new CodexReadTracker(threadId, (messageIds, evidence) => {
    try {
      // The read may land before the sender has recorded the push as
      // delivered; reading it proves delivery too, so record both.
      context.repos.agentMessages.markReadByEvidence(agentId, messageIds, {
        evidence,
        via: 'adapter',
        session,
      });
    } catch (error) {
      process.stderr.write(
        `Concord: could not record a read receipt: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  });
  client.onNotification((notification) => {
    reads.notify(notification);
  });
  await client.connect();
  await client.resumeThread(threadId);
  const adapter = new CodexAppServerAdapter(client, threadId, () => client.currentTurnId(), reads);
  const relay = await startAgentRelay({
    repos: context.repos,
    agentId,
    address: relayAddress(context.concordPath, agentId),
    adapter,
    pullFallback: true,
    session,
  });
  const stop = (): void => {
    void relay.close().finally(() => {
      client.close();
      process.exitCode = 0;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  // The app-server this relay drives belongs to one Codex session. When it goes
  // away, a relay left running would keep the endpoint marked connected, and
  // the next session for this thread would never start its own.
  client.onDisconnect(() => {
    process.stderr.write(
      'Concord: the Codex app-server closed; stopping this relay so the next Codex session hosts the thread.\n',
    );
    stop();
  });
  await new Promise<void>((resolve) => {
    process.once('beforeExit', () => {
      resolve();
    });
  });
}

export interface CodexReadyOptions {
  readonly attempts?: number;
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
}

/**
 * Poll the app-server's `/readyz` until it answers. Each probe carries its own
 * timeout: a listener that accepts the connection but never replies would
 * otherwise hang `fetch` forever and the attempt cap below would never apply.
 */
export async function waitForCodexServer(
  url: string,
  server: { readonly exitCode: number | null },
  options: CodexReadyOptions = {},
): Promise<void> {
  const { attempts = 50, intervalMs = 100, probeTimeoutMs = 2000 } = options;
  const healthUrl = url.replace(/^ws:/u, 'http:') + '/readyz';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (server.exitCode !== null) {
      throw new Error(
        `Codex app-server exited before it became ready (${String(server.exitCode)}).`,
      );
    }
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(probeTimeoutMs) });
      if (response.ok) return;
    } catch {
      // The listener may not have bound yet, or did not answer in time.
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for the Codex app-server to become ready.');
}

export function codexManagedEnvironment(url: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, CONCORD_CODEX_APP_SERVER_URL: url };
}

export function codexManagedLaunchContext(
  repoRoot: string,
  url: string,
  env: NodeJS.ProcessEnv,
): { cwd: string; env: NodeJS.ProcessEnv } {
  return { cwd: repoRoot, env: codexManagedEnvironment(url, env) };
}

/**
 * `-c` / `--config` overrides that must reach `codex app-server`.
 * The remote TUI still gets the full argv (including `--profile` and
 * TUI-only flags). Codex rejects `--profile` on app-server itself.
 */
export function codexAppServerConfigArgs(args: readonly string[]): string[] {
  const forwarded: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;

    if (arg === '-c' || arg === '--config') {
      forwarded.push(arg);
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith('-')) {
        forwarded.push(value);
        index += 1;
      }
      continue;
    }

    if (arg.startsWith('-c=') || arg.startsWith('--config=')) {
      forwarded.push(arg);
    }
  }
  return forwarded;
}

/** Argv for the managed Codex app-server and remote TUI processes. */
export function codexLaunchArgv(
  url: string,
  args: readonly string[],
): { appServer: string[]; tui: string[] } {
  return {
    appServer: ['app-server', '--listen', url, ...codexAppServerConfigArgs(args)],
    tui: ['--remote', url, ...args],
  };
}

export async function launchCodex(args: readonly string[], repoRoot: string): Promise<void> {
  const executable = executablePath('codex', process.env);
  if (executable === undefined) {
    reportMissingHarnessCli('Codex CLI', 'npm i -g @openai/codex');
    return;
  }
  const selectedPath = resolve(executable);
  const port = await availablePort();
  const url = `ws://127.0.0.1:${String(port)}`;
  // The app-server, not the remote TUI, owns MCP child processes. Give both
  // processes the URL so SessionStart's detached Concord host inherits it and
  // connects back to this exact server instead of falling back to daemon proxy.
  // Codex intentionally filters the environment of MCP children, so also run
  // the complete managed tree from the resolved repository root.
  const context = codexManagedLaunchContext(repoRoot, url, process.env);
  const argv = codexLaunchArgv(url, args);
  const server = spawnCommand(selectedPath, argv.appServer, {
    ...context,
    stdio: ['ignore', 'ignore', 'inherit'],
    windowsHide: true,
  });
  try {
    await waitForCodexServer(url, server);
    const tui = spawnCommand(selectedPath, argv.tui, {
      ...context,
      stdio: 'inherit',
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      tui.once('error', reject);
      tui.once('exit', resolve);
    });
    if (code !== null && code !== 0) process.exitCode = code;
  } finally {
    stopCommand(server, context.env);
  }
}

export function registerAdaptersCommand(program: Command): void {
  const adapters = program.command('adapters').description('Manage global harness adapters');
  const repoRoot = (): string => resolveRepoRoot(process.cwd(), process.env);
  adapters
    .command('install')
    .description('Install adapters into every detected harness')
    .option('--require', 'exit non-zero unless every detected adapter installs')
    .action((options) => {
      const report = installGlobalAdapters(import.meta.url, process.env, repoRoot());
      process.stdout.write(`${renderAdapterReport(report)}\n`);
      if (
        options.require === true &&
        report.some((entry) => entry.detected && entry.status !== 'installed')
      ) {
        process.exitCode = 1;
      }
    });
  adapters
    .command('status')
    .description('Show detection, installation, and delivery capability by harness')
    .action(() => {
      process.stdout.write(
        `${renderAdapterReport(statusGlobalAdapters(process.env, repoRoot()))}\n`,
      );
    });
  adapters
    .command('doctor')
    .description('Probe installed adapters and explain degraded delivery')
    .action(() => {
      process.stdout.write(
        `${renderAdapterReport(statusGlobalAdapters(process.env, repoRoot()))}\n`,
      );
    });
  adapters
    .command('uninstall')
    .description('Remove only globally installed Concord adapter artifacts')
    .action(() => {
      process.stdout.write(`${renderAdapterReport(uninstallGlobalAdapters(process.env))}\n`);
    });
  adapters
    .command('ensure', { hidden: true })
    .description("Check one harness's adapter; install or repair it if the user opted in")
    .argument('<harness>', 'Harness to check')
    .action((harness) => {
      const parsed = z.enum(harnessNames).safeParse(harness);
      if (!parsed.success) throw new Error(`Unknown harness: ${harness}`);
      const result = ensureHarnessAdapter(parsed.data, {
        moduleUrl: import.meta.url,
        env: process.env,
        autoAdapters: readUserConfig(process.env).autoAdapters === true,
        repoRoot: repoRoot(),
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    });
  adapters
    .command('openhands')
    .description('Add Concord to an OpenHands conversation request (JSON on stdin and stdout)')
    .action(() => {
      if (process.stdin.isTTY) throw new Error('Pipe an OpenHands conversation request to stdin.');
      const request = configureOpenHandsRequest(readFileSync(0, 'utf8'));
      process.stdout.write(`${JSON.stringify(request)}\n`);
    });
  adapters
    .command('codex')
    .description('Launch Codex through a Concord-reachable local app-server')
    .argument('[args...]', 'Arguments forwarded to the Codex TUI')
    // Codex's own flags (-c, --profile, --dangerously-bypass-..., ...) are
    // forwarded, not parsed here. Only -c/--config also go to app-server
    // (see codexAppServerConfigArgs); --profile stays on the remote TUI.
    .allowUnknownOption()
    .action(async (args) => launchCodex(args, repoRoot()));
  adapters
    .command('copilot')
    .description('Launch Copilot CLI with idle wake-up through its local embedded server')
    .argument('[args...]', 'Arguments forwarded to the Copilot TUI')
    // Copilot's own flags (-i, --allow-tool, ...) are forwarded, not parsed here.
    .allowUnknownOption()
    .action(async (args) => launchCopilot(args));
  adapters
    .command('opencode')
    .description('Launch OpenCode as an identified session Concord can steer and wake')
    .argument('[args...]', 'Arguments forwarded to OpenCode')
    // OpenCode's own flags (--model, --prompt, ...) are forwarded, not parsed here.
    .allowUnknownOption()
    .action(async (args) => {
      const { launchOpencode } = await import('./opencode-adapter.js');
      await launchOpencode(args);
    });
  adapters
    .command('openclaw')
    .description('Receive live Concord messages through a running OpenClaw Gateway')
    .requiredOption('--agent <id>', 'OpenClaw agent ID, for example main')
    .action(async ({ agent }) => {
      const { launchOpenclaw } = await import('./openclaw-adapter.js');
      await launchOpenclaw(agent, repoRoot());
    });
  adapters
    .command('gemini')
    .description('Launch Gemini CLI with its Concord inbox monitor started on the first turn')
    .argument('[args...]', 'Arguments forwarded to Gemini CLI')
    // Gemini's own flags (-m, --approval-mode, -i, ...) are forwarded, not parsed here.
    .allowUnknownOption()
    .action(async (args) => launchGemini(args));
  adapters
    .command('host-copilot', { hidden: true })
    .requiredOption('--agent <id>')
    .requiredOption('--session <id>')
    .option('--server <address>', "Embedded server address; defaults to the launcher's")
    .action(async (options) => {
      const address = options.server ?? copilotServerAddress();
      if (address === undefined) throw new Error('No Copilot embedded server address.');
      const access = cloudAccess(process.cwd());
      if (access.kind === 'unusable') throw new Error(`Concord Cloud: ${access.reason}`);
      if (access.kind === 'cloud') {
        await hostCopilotInCloud(access.runtime, options.agent, options.session, address);
        return;
      }
      await hostCopilot(options.agent, options.session, address);
    });
  adapters
    .command('host-codex', { hidden: true })
    .requiredOption('--agent <id>')
    .requiredOption('--thread <id>')
    .action(async (options) => {
      if (!codexThreadHostable(process.env)) {
        throw new Error(
          'This Codex thread runs in another app (Conductor), whose own app-server owns it. ' +
            'Concord delivers to it through its hooks instead; no host is needed.',
        );
      }
      const access = cloudAccess(process.cwd());
      if (access.kind === 'unusable') throw new Error(`Concord Cloud: ${access.reason}`);
      if (access.kind === 'cloud') {
        await hostCodexInCloud(access.runtime, options.agent, options.thread);
        return;
      }
      await hostCodex(options.agent, options.thread);
    });
}
