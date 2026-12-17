import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { userHome } from '../config/paths.js';
import { upsertBlock } from './block.js';
import { CONCORD_INSTRUCTIONS } from './instructions.js';
import {
  agentKindEnv,
  CONCORD_SERVER_KEY,
  hasMcpServer,
  isConcordServerOwned,
  McpConfigParseError,
  removeMcpServer,
  upsertMcpServer,
} from './mcp-config.js';

/** Repo-relative Warp app MCP file. Warp detects it and starts it only after approval. */
export const WARP_PROJECT_MCP_RELATIVE = join('.warp', '.mcp.json');

export interface WarpMcpFileState {
  readonly present: boolean;
  readonly owned: boolean;
  readonly malformed: boolean;
}

/** Warp app global MCP file. Documented as `~/.warp/.mcp.json`. */
export function warpAppGlobalMcpPath(env: NodeJS.ProcessEnv): string {
  return join(userHome(env), '.warp', '.mcp.json');
}

export function warpProjectMcpPath(repoRoot: string): string {
  return join(repoRoot, WARP_PROJECT_MCP_RELATIVE);
}

/**
 * Warp Agent CLI MCP file.
 *
 * macOS publishes `~/.warp_cli/.mcp.json`. Linux and Windows publish a
 * settings.toml directory and do not publish this filename, so those
 * platforms return undefined and setup does not invent a path.
 */
export function warpCliMcpPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'darwin') return undefined;
  return join(userHome(env), '.warp_cli', '.mcp.json');
}

/**
 * User-level files Concord may write. Project `.warp/.mcp.json` is absent
 * here: repo setup owns it, and it does not replace the global file.
 */
export function warpUserMcpPaths(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const paths = [warpAppGlobalMcpPath(env)];
  const cli = warpCliMcpPath(env, platform);
  if (cli !== undefined) paths.push(cli);
  return paths;
}

/**
 * Files global mode may edit. Install still uses {@link warpUserMcpPaths}.
 * Disable also sees a CLI file that is already on disk, so turning global
 * mode off removes a macOS registration even when this process is not on macOS.
 */
export function warpGlobalModePaths(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const paths = warpUserMcpPaths(env, platform);
  const cli = join(userHome(env), '.warp_cli', '.mcp.json');
  if (!paths.includes(cli) && existsSync(cli)) paths.push(cli);
  return paths;
}

/**
 * Recall which user-level Warp file global mode added, separately for the app
 * and CLI files. The two files share one adapter but never one ownership record:
 * the app may already have a concord entry when global mode only wrote the CLI.
 */
export function warpMcpOwnershipId(path: string): string {
  return basename(dirname(path)) === '.warp_cli' ? 'warp-cli' : 'warp';
}

/** `warp` on PATH, an existing `~/.warp` directory, or macOS `~/.warp_cli`. */
export function warpDetected(
  env: NodeJS.ProcessEnv,
  executable: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (executable !== undefined) return true;
  if (existsSync(dirname(warpAppGlobalMcpPath(env)))) return true;
  const cli = warpCliMcpPath(env, platform);
  return cli !== undefined && existsSync(dirname(cli));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** A CONCORD_REPO_ROOT the user pinned in a user-level Warp file. */
function pinnedRepoRoot(existing: string | undefined): string | undefined {
  if (existing === undefined || existing.trim() === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(existing);
    if (!isRecord(parsed)) return undefined;
    const servers = parsed['mcpServers'];
    if (!isRecord(servers)) return undefined;
    const entry = servers[CONCORD_SERVER_KEY];
    if (!isRecord(entry)) return undefined;
    const env = entry['env'];
    if (!isRecord(env)) return undefined;
    const root = env['CONCORD_REPO_ROOT'];
    return typeof root === 'string' && root.trim() !== '' ? root : undefined;
  } catch {
    return undefined;
  }
}

/** The environment Concord writes into a user-level Warp entry, keeping a pinned repository root. */
export function warpUserMcpEnv(existing: string | undefined): Record<string, string> {
  const root = pinnedRepoRoot(existing);
  return {
    ...agentKindEnv('warp'),
    ...(root === undefined ? {} : { CONCORD_REPO_ROOT: root }),
  };
}

/**
 * Whether uninstall may remove a user-level Warp entry. A pinned
 * CONCORD_REPO_ROOT is a user customization user-level setup never writes, so
 * the entry stays theirs.
 */
export function isWarpUserConcordServerOwned(existing: string): boolean {
  return isConcordServerOwned(existing) && pinnedRepoRoot(existing) === undefined;
}

export function warpMcpFileState(path: string): WarpMcpFileState {
  if (!existsSync(path)) return { present: false, owned: false, malformed: false };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { present: false, owned: false, malformed: true };
  }
  if (text.trim() === '') return { present: false, owned: false, malformed: false };
  try {
    JSON.parse(text);
  } catch {
    return { present: false, owned: false, malformed: true };
  }
  const present = hasMcpServer(text);
  return { present, owned: present && isConcordServerOwned(text), malformed: false };
}

function writeWarpMcpFile(path: string, repoRoot?: string): void {
  let existing: string | undefined;
  if (existsSync(path)) {
    try {
      existing = readFileSync(path, 'utf8');
    } catch {
      throw new McpConfigParseError(path, 'could not be read');
    }
  }
  if (existing !== undefined && hasMcpServer(existing) && !isConcordServerOwned(existing)) return;
  let next: string;
  try {
    next = upsertMcpServer(existing, repoRoot, warpUserMcpEnv(existing));
  } catch {
    throw new McpConfigParseError(path);
  }
  if (next === existing) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
}

export function installWarpUserConfigs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  executable?: string,
): void {
  if (!warpDetected(env, executable, platform)) return;
  const failures: Error[] = [];
  for (const path of warpUserMcpPaths(env, platform)) {
    try {
      writeWarpMcpFile(path);
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  const failure = failures[0];
  if (failure !== undefined) throw failure;
}

export function uninstallWarpUserConfigs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): void {
  for (const path of warpUserMcpPaths(env, platform)) {
    if (!existsSync(path)) continue;
    let existing: string;
    try {
      existing = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    if (!isWarpUserConcordServerOwned(existing)) continue;
    try {
      writeFileSync(path, removeMcpServer(existing));
    } catch {
      // A file that parsed for the ownership check and then failed to rewrite stays as it was.
    }
  }
}

/**
 * Merge Concord's block into an existing `WARP.md`.
 *
 * Warp prefers `WARP.md` over `AGENTS.md` in the same directory. Creating
 * `WARP.md` would hide the `AGENTS.md` block setup already writes, so a
 * missing file is left missing.
 */
export function installWarpRules(repoRoot: string): string | undefined {
  const path = join(repoRoot, 'WARP.md');
  if (!existsSync(path)) return undefined;
  let existing: string;
  try {
    existing = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  const next = upsertBlock(existing, CONCORD_INSTRUCTIONS);
  if (next !== existing) writeFileSync(path, next);
  return 'WARP.md';
}
