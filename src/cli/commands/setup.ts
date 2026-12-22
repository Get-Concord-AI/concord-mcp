import { removeImportedCursorHooks } from '../../install/codex-imported-hooks.js';
import type { Command } from '@commander-js/extra-typings';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Readable } from 'node:stream';

import { installAntigravityHooks } from '../../install/antigravity-hooks.js';
import { installClaudeHook } from '../../install/claude-hooks.js';
import { installCodexMcpConfig } from '../../install/codex-config.js';
import { installDevinMcpConfig } from '../../install/devin-config.js';
import { installDevinHooks } from '../../install/devin-hooks.js';
import { installKiroWorkspaceHooks } from '../../install/kiro-config.js';
import { applyGlobalMode, type GlobalModeReport } from '../../install/global-mode.js';
import { readUserConfig, writeUserConfig } from '../../config/user-config.js';
import { standaloneInstall, standaloneUpgrade } from '../../config/install-mode.js';
import { installConcord } from '../../install/index.js';
import {
  clientSelected,
  parseSetupClients,
  UnknownSetupClientError,
} from '../../domain/setup-clients.js';
import {
  installGlobalAdapters,
  renderAdapterReport,
  type AdapterReport,
} from '../../install/adapters/index.js';
import {
  McpConfigParseError,
  installMcpConfigs,
  removeGlobalCursorConcord,
} from '../../install/mcp-config.js';
import { cloudTargetFor } from '../../cloud/target.js';
import { resolveRepoRoot, workspaceIdForRoot } from '../../config/paths.js';
import { runInteractive } from '../../install/spawn-command.js';
import { findAvailableUpdate, type AvailableUpdate } from '../../update-notifier.js';
import { VERSION } from '../../version.js';

/** Ignores everything in `.concord/`, including this file, so nothing needs committing. */
const CONCORD_GITIGNORE =
  '# Created by concord setup. Keeps the local Concord workspace untracked.\n*\n';

export interface SetupOptions {
  claudeHooks?: boolean;
  mcp?: boolean;
  adapters?: boolean;
  requireAdapters?: boolean;
  /** Turn global mode on or off, as `resolveGlobalChoice` decided; undefined leaves it. */
  global?: boolean;
  /** Write the repository's instruction and MCP files even though global mode is on. */
  repoFiles?: boolean;
  /** Save whether sessions repair their own harness adapter; undefined leaves it. */
  autoAdapters?: boolean;
  /**
   * Comma-separated harness ids. Undefined configures every client, as setup
   * does today. `claude` is an alias of `claude-code`.
   */
  clients?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Where this repository's Concord state lives after setup: its local store, or
 * Concord Cloud on a linked machine, where setup creates no local state.
 */
export type SetupState =
  | { readonly kind: 'local'; readonly concordPath: string }
  | { readonly kind: 'cloud'; readonly projectKey: string; readonly apiUrl: string };

export interface SetupResult {
  repoRoot: string;
  workspaceId: string;
  state: SetupState;
  written: string[];
  adapters: AdapterReport[];
  /** True when global mode was on and no instruction or MCP file was written into the repository. */
  repoFilesSkipped: boolean;
  globalMode?: GlobalModeReport;
}

export interface SetupUpgradeDependencies {
  env?: NodeJS.ProcessEnv;
  interactive?: boolean;
  resolveUpdate?: (
    currentVersion: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<AvailableUpdate | undefined>;
  askToUpgrade?: (update: AvailableUpdate) => Promise<boolean>;
  installUpdate?: (env: NodeJS.ProcessEnv) => Promise<number>;
  write?: (message: string) => void;
}

export interface GlobalChoiceDependencies {
  flag?: boolean;
  env: NodeJS.ProcessEnv;
  interactive: boolean;
  ask?: () => Promise<boolean | undefined>;
}

/** The terminal a setup question is asked on. */
export interface PromptStreams {
  input: NodeJS.ReadableStream & Pick<Readable, 'readableEnded'>;
  output: NodeJS.WritableStream;
}

/**
 * Ask one question. Ctrl+D is no answer (undefined) rather than an unhandled
 * rejection, so each caller decides what an unanswered question means.
 */
export async function askQuestion(
  question: string,
  streams: PromptStreams = { input: process.stdin, output: process.stdout },
): Promise<string | undefined> {
  if (streams.input.readableEnded) {
    return undefined;
  }

  const prompt = createInterface(streams);
  const controller = new AbortController();

  prompt.once('close', () => {
    controller.abort();
  });

  try {
    return await prompt.question(question, { signal: controller.signal });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'AbortError') throw error;
    streams.output.write('\n');
    return undefined;
  } finally {
    prompt.close();
  }
}

/** Yes by default; no answer leaves global mode as it is. */
async function askGlobalMode(): Promise<boolean | undefined> {
  const answer = await askQuestion(
    'Let your agents use Concord in repositories where you have not run concord setup? [Y/n] ',
  );
  return answer === undefined ? undefined : !/^(?:n|no)$/iu.test(answer.trim());
}

/**
 * Whether setup turns global mode on or off: a flag decides, a saved "on" is
 * re-applied, and otherwise the question is asked once, interactively (yes by default).
 */
export async function resolveGlobalChoice(
  dependencies: GlobalChoiceDependencies,
): Promise<boolean | undefined> {
  if (dependencies.flag !== undefined) return dependencies.flag;
  const current = readUserConfig(dependencies.env).globalMode;
  if (current !== undefined) return current ? true : undefined;
  if (!dependencies.interactive) return undefined;
  return (dependencies.ask ?? askGlobalMode)();
}

/** Yes by default; no answer leaves the setting as it is. */
async function askAutoAdapters(): Promise<boolean | undefined> {
  const answer = await askQuestion(
    'When you add a coding client later, let Concord install its adapter the first time it ' +
      "starts? For Grok this installs and trusts Concord's plugin. [Y/n] ",
  );
  return answer === undefined ? undefined : !/^(?:n|no)$/iu.test(answer.trim());
}

/**
 * Whether sessions may install or repair their harness adapter: a flag
 * decides, a saved answer stands, and otherwise the question is asked once.
 */
export async function resolveAutoAdaptersChoice(
  dependencies: GlobalChoiceDependencies,
): Promise<boolean | undefined> {
  if (dependencies.flag !== undefined) return dependencies.flag;
  if (readUserConfig(dependencies.env).autoAdapters !== undefined) return undefined;
  if (!dependencies.interactive) return undefined;
  return (dependencies.ask ?? askAutoAdapters)();
}

async function askToUpgrade(update: AvailableUpdate): Promise<boolean> {
  const answer = await askQuestion(
    `Concord ${update.currentVersion} → ${update.latestVersion} is available. ` +
      'Upgrade before setup? [y/N] ',
  );
  return answer !== undefined && /^(?:y|yes)$/iu.test(answer.trim());
}

function installUpdate(env: NodeJS.ProcessEnv): Promise<number> {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // A curl install has no npm; rerunning its installer replaces it in place.
  const standalone = standaloneInstall();
  const upgrade =
    standalone === undefined
      ? { command: npm, args: ['install', '-g', '@concord-ai/concord-mcp@latest'], env: {} }
      : standaloneUpgrade(standalone);
  // Through `runInteractive`, which sends Windows' `npm.cmd` through cmd.exe as Node requires.
  return runInteractive(upgrade.command, upgrade.args, { ...env, ...upgrade.env });
}

/** Offer an explicit upgrade before setup writes repository or client configuration. */
export async function maybeUpgradeBeforeSetup(
  dependencies: SetupUpgradeDependencies = {},
): Promise<boolean> {
  const interactive = dependencies.interactive ?? (process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) return false;

  const env = dependencies.env ?? process.env;
  const resolveUpdate = dependencies.resolveUpdate ?? findAvailableUpdate;
  const update = await resolveUpdate(VERSION, env);
  if (update === undefined) return false;

  const confirmed = await (dependencies.askToUpgrade ?? askToUpgrade)(update);
  if (!confirmed) return false;

  const exitCode = await (dependencies.installUpdate ?? installUpdate)(env);
  if (exitCode !== 0) {
    throw new Error(`Concord upgrade failed with exit code ${String(exitCode)}.`);
  }

  (dependencies.write ?? ((message) => process.stdout.write(message)))(
    `Concord upgraded to ${update.latestVersion}. Rerun concord setup to configure it.\n`,
  );
  return true;
}

/**
 * Make `.concord/` ignore itself so setup never edits the repository's shared
 * `.gitignore`. An existing file keeps its rules so teams can add negations;
 * setup only prepends the catch-all when it is missing, so the rules after it
 * still re-include what they name.
 */
export function ensureConcordIgnored(concordPath: string): void {
  const gitignorePath = join(concordPath, '.gitignore');
  const stat = lstatSync(gitignorePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    // Replace a symlink (or other non-file) rather than writing through it,
    // which could edit a shared, tracked ignore file elsewhere in the repo.
    if (stat !== undefined) rmSync(gitignorePath);
    mkdirSync(concordPath, { recursive: true });
    writeFileSync(gitignorePath, CONCORD_GITIGNORE);
    return;
  }
  // Drop a leading byte-order mark so it cannot end up in front of a rule.
  const current = readFileSync(gitignorePath, 'utf8').replace(/^\uFEFF/u, '');
  const rules = current.split(/\r?\n/u).map((line) => line.trim());
  if (rules.includes('*')) return;
  writeFileSync(gitignorePath, `${CONCORD_GITIGNORE}${current}`);
}

/**
 * Set up one repository completely: state, instructions, and client registration.
 *
 * Setup never decides where Concord works: that is the machine's link. On a
 * linked machine it installs the harness side and creates no local store,
 * which would be a second network no cloud agent could reach.
 */
export async function runSetup(cwd: string, options: SetupOptions = {}): Promise<SetupResult> {
  // Reject a bad id before any store, instruction, or client file is written.
  const clients = parseSetupClients(options.clients);
  const env = options.env ?? process.env;
  const repoRoot = resolveRepoRoot(cwd, env);
  const cloud = cloudTargetFor(repoRoot, env);
  let state: SetupState;
  if (cloud === undefined) {
    // Setting a repository up gives it its own store, whatever global mode says.
    const [{ openContext }, { writeArtifacts }] = await Promise.all([
      import('../context.js'),
      import('../../artifacts/index.js'),
    ]);
    const ctx = openContext(cwd, env, { local: true });
    ensureConcordIgnored(ctx.concordPath);
    writeArtifacts(ctx.concordPath, ctx.repos);
    state = { kind: 'local', concordPath: ctx.concordPath };
  } else {
    state = { kind: 'cloud', ...cloud };
  }

  // With global mode on, the user-level registrations and instructions already
  // cover each harness, so the repository's copies are redundant and only
  // dirty its working tree. `--repo-files` writes them anyway.
  const globalOn = options.global ?? readUserConfig(env).globalMode === true;
  const writeRepoFiles = options.repoFiles === true || !globalOn;
  const written = writeRepoFiles ? installConcord(repoRoot, clients) : [];
  let adapters: AdapterReport[] = [];
  if (options.claudeHooks === true && clientSelected(clients, 'claude-code')) {
    written.push(installClaudeHook(repoRoot));
  }
  if (options.mcp !== false) {
    if (writeRepoFiles) {
      if (clientSelected(clients, 'devin')) written.push(installDevinHooks(repoRoot));
      written.push(...installMcpConfigs(repoRoot, clients));
      if (clientSelected(clients, 'antigravity')) written.push(installAntigravityHooks(repoRoot));
      if (clientSelected(clients, 'kiro')) written.push(installKiroWorkspaceHooks(repoRoot));
    }
    // Global mode owns a user-level Cursor entry; without it, one is a stale
    // registration that would shadow this repository's pinned one. Leaving
    // Cursor out of --clients must not delete that entry.
    if (!globalOn && clientSelected(clients, 'cursor')) {
      const migratedCursorConfig = removeGlobalCursorConcord(env);
      if (migratedCursorConfig !== undefined) written.push(migratedCursorConfig);
    }
    if (clientSelected(clients, 'codex')) written.push(installCodexMcpConfig(env));
    // Imported Cursor commands live in Codex's hooks file. Skip the file when
    // Codex itself is not being configured.
    if (clientSelected(clients, 'codex')) {
      const importedHooks = removeImportedCursorHooks(env);
      if (importedHooks !== undefined) written.push(importedHooks);
    }
    if (writeRepoFiles && clientSelected(clients, 'devin')) {
      written.push(installDevinMcpConfig(env, repoRoot));
    }
  }
  // Global mode runs inside the adapter step, before readiness is judged, so the
  // user-level settings it writes count when the repository holds no copies.
  const globalRun: { report?: GlobalModeReport } = {};
  const applyGlobal = (): void => {
    if (options.global === undefined || globalRun.report !== undefined) return;
    const saved = readUserConfig(env);
    globalRun.report = applyGlobalMode(env, options.global, {
      mcp: options.mcp !== false,
      registrations: saved.globalRegistrations ?? [],
      openclawFiles: saved.globalOpenclawFiles ?? [],
      ...(clients === undefined ? {} : { clients }),
    });
    written.push(
      writeUserConfig(env, {
        globalMode: options.global,
        globalRegistrations: globalRun.report.registrations,
        globalOpenclawFiles: globalRun.report.openclawFiles,
      }),
      ...globalRun.report.written,
    );
  };
  // `env` is also the unit-test/config-path seam. Avoid touching unrelated
  // real harness homes unless adapter installation was explicitly requested.
  const installAdapters = options.adapters ?? (options.mcp !== false && options.env === undefined);
  if (installAdapters) {
    const installed = installGlobalAdapters(
      import.meta.url,
      env,
      repoRoot,
      undefined,
      applyGlobal,
      clients,
    );
    // --require-adapters and the printed report judge only the named clients.
    adapters =
      clients === undefined
        ? installed
        : installed.filter((adapter) => clients.has(adapter.harness));
    for (const adapter of adapters) {
      if (adapter.installedPath !== undefined) written.push(adapter.installedPath);
    }
    if (
      options.requireAdapters === true &&
      adapters.some((adapter) => adapter.detected && adapter.status !== 'installed')
    ) {
      const incomplete = adapters
        .filter((adapter) => adapter.detected && adapter.status !== 'installed')
        .map((adapter) => `${adapter.harness}:${adapter.status}`)
        .join(', ');
      throw new Error(`Required harness adapters are incomplete: ${incomplete}`);
    }
  }
  if (options.autoAdapters !== undefined) {
    written.push(writeUserConfig(env, { autoAdapters: options.autoAdapters }));
  }
  applyGlobal();
  return {
    repoRoot,
    workspaceId: workspaceIdForRoot(repoRoot),
    state,
    // A file touched by two installers is still one file to the reader.
    written: [...new Set(written)],
    adapters,
    repoFilesSkipped: !writeRepoFiles,
    ...(globalRun.report === undefined ? {} : { globalMode: globalRun.report }),
  };
}

/** Say why the repository was left alone and which harnesses already work without its files. */
function renderRepoFilesSkipped(adapters: readonly AdapterReport[]): string {
  const covered = adapters
    .filter((adapter) => adapter.status === 'installed')
    .map((adapter) => adapter.harness);
  return (
    '    (none in the repository: global mode is on, so the machine-wide setup covers it)\n' +
    (covered.length > 0 ? `  covered by machine-wide adapters: ${covered.join(', ')}\n` : '') +
    '  Run concord setup --repo-files to write the repository files anyway.\n'
  );
}

export function registerSetupCommand(program: Command): void {
  program
    .command('setup')
    .description('Set up Concord state, instructions, and MCP clients for this repository')
    .option(
      '--claude-hooks',
      'also install an opt-in Claude Code PreToolUse overlap hook into .claude/settings.json',
    )
    .option('--no-mcp', 'skip MCP client registration; write local state and instructions only')
    .option(
      '--clients <list>',
      'configure only these client ids, comma-separated (default: every client; claude means claude-code)',
    )
    .option('--no-adapters', 'skip global harness adapter installation')
    .option('--require-adapters', 'fail unless every detected harness adapter is ready')
    .option('--global', 'let agents use Concord in repositories that were not set up')
    .option('--no-global', 'turn that off and remove its user-level instructions')
    .option(
      '--repo-files',
      'write the repository instruction and MCP files even when global mode is on',
    )
    .option('--auto-adapters', 'install a harness adapter when a session finds it missing')
    .option('--no-auto-adapters', 'only report a missing harness adapter')
    .action(async (options) => {
      try {
        parseSetupClients(options.clients);
        if (await maybeUpgradeBeforeSetup()) return;

        const global = await resolveGlobalChoice({
          ...(options.global === undefined ? {} : { flag: options.global }),
          env: process.env,
          interactive: process.stdin.isTTY && process.stdout.isTTY,
        });
        const autoAdapters =
          options.adapters && options.mcp
            ? await resolveAutoAdaptersChoice({
                ...(options.autoAdapters === undefined ? {} : { flag: options.autoAdapters }),
                env: process.env,
                interactive: process.stdin.isTTY && process.stdout.isTTY,
              })
            : undefined;
        const setupOptions: SetupOptions = {
          mcp: options.mcp,
          adapters: options.adapters,
          ...(options.requireAdapters === true ? { requireAdapters: true } : {}),
          ...(global === undefined ? {} : { global }),
          ...(options.repoFiles === true ? { repoFiles: true } : {}),
          ...(autoAdapters === undefined ? {} : { autoAdapters }),
          ...(options.clients === undefined ? {} : { clients: options.clients }),
        };
        if (options.claudeHooks === true) {
          setupOptions.claudeHooks = true;
        }
        const result = await runSetup(process.cwd(), setupOptions);
        process.stdout.write(
          `Concord setup complete\n` +
            `  repository: ${result.repoRoot}\n` +
            `  workspace:  ${result.workspaceId}\n` +
            `  state:      ${
              result.state.kind === 'local'
                ? result.state.concordPath
                : `Concord Cloud, ${result.state.projectKey} (this machine is linked; no local state)`
            }\n` +
            `  configured:\n`,
        );
        for (const path of result.written) {
          process.stdout.write(`    ${path}\n`);
        }
        if (result.repoFilesSkipped) {
          process.stdout.write(renderRepoFilesSkipped(result.adapters));
        }
        if (result.adapters.length > 0) {
          process.stdout.write(`\n${renderAdapterReport(result.adapters)}\n`);
        }
        if (result.globalMode !== undefined) {
          process.stdout.write(
            global === true
              ? '\nGlobal mode on: agents use Concord in repositories without concord setup, ' +
                  (result.state.kind === 'cloud'
                    ? 'through Concord Cloud while this machine is linked.\n'
                    : 'recorded in ~/.concord/global.db.\n')
              : '\nGlobal mode off.\n',
          );
          for (const warning of result.globalMode.warnings) {
            process.stdout.write(`  could not update ${warning}\n`);
          }
        }
        if (options.claudeHooks === true) {
          process.stdout.write(
            'PreToolUse hook installed. Set CONCORD_TASK=<your task id> so it excludes your own claim.\n',
          );
        }
        if (options.mcp) {
          process.stdout.write(
            'Restart your coding client so it reloads the project MCP server.\n' +
              'Codex: run /hooks once and trust the Concord hooks. Until you do, Codex skips ' +
              'them silently and cannot receive messages from other agents.\n',
          );
        }
      } catch (error) {
        if (!(error instanceof McpConfigParseError || error instanceof UnknownSetupClientError)) {
          throw error;
        }
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
      }
    });
}
