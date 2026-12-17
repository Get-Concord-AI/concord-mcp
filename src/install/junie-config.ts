import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { userHome } from '../config/paths.js';
import {
  agentKindEnv,
  concordServerCommand,
  hasMcpServer,
  isConcordServerOwned,
  junieServerCommand,
  removeMcpServer,
  upsertMcpServer,
} from './mcp-config.js';

/** Junie's config home: `JUNIE_HOME` when set, else `~/.junie`. */
export function junieHome(env: NodeJS.ProcessEnv): string {
  const configured = env['JUNIE_HOME']?.trim();
  return configured === undefined || configured === '' ? join(userHome(env), '.junie') : configured;
}

function junieMcpPath(env: NodeJS.ProcessEnv): string {
  return join(junieHome(env), 'mcp', 'mcp.json');
}

/**
 * Env for Junie's MCP entry. Junie never sets another harness's project
 * variable, so one the server inherits — a `CLAUDE_PROJECT_DIR` from the
 * shell Junie was launched in, say — can only misdirect it at another
 * repository, and `hasExplicitRepoRoot` would then also skip the MCP-roots
 * correction. Blank overrides neutralize the inherited values: Concord
 * treats blank as unset in either case, so resolution falls to the server's
 * cwd and the roots answer.
 */
function junieMcpEnv(): Record<string, string> {
  return { ...agentKindEnv('junie'), CLAUDE_PROJECT_DIR: '', DEVIN_PROJECT_DIR: '' };
}

/** What Junie's `mcp/mcp.json` says about Concord, as `concord doctor` reads it. */
export type JunieMcpStatus =
  | { state: 'installed' }
  | { state: 'missing' }
  | { state: 'outdated'; command: string | undefined; expected: string };

/**
 * Junie's MCP registration state on `platform`. A Concord-owned entry whose
 * command is not the one Junie can spawn there — an old bare `concord-mcp` on
 * Windows, for example — is `outdated`, so doctor asks for setup to rewrite it
 * instead of reporting it installed.
 */
export function junieMcpStatus(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): JunieMcpStatus {
  const mcpPath = junieMcpPath(env);
  try {
    if (!existsSync(mcpPath)) return { state: 'missing' };
    const existing = readFileSync(mcpPath, 'utf8');
    if (!hasMcpServer(existing)) return { state: 'missing' };
    if (!isConcordServerOwned(existing)) return { state: 'installed' };
    const expected = junieServerCommand(platform);
    const command = concordServerCommand(existing);
    if (command !== expected) return { state: 'outdated', command, expected };
    return { state: 'installed' };
  } catch {
    // An unreadable file — or a directory sitting at that path — means the
    // registration state is unknown, not a crash for `concord doctor`.
    return { state: 'missing' };
  }
}

export function junieMcpInstalled(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return junieMcpStatus(env, platform).state === 'installed';
}

export function installJunieMcpConfig(env: NodeJS.ProcessEnv): void {
  const mcpPath = junieMcpPath(env);
  const existing = existsSync(mcpPath) ? readFileSync(mcpPath, 'utf8') : undefined;
  if (existing !== undefined && hasMcpServer(existing) && !isConcordServerOwned(existing)) return;

  const updated = upsertMcpServer(existing, undefined, junieMcpEnv(), junieServerCommand());
  if (updated === existing) return;

  mkdirSync(dirname(mcpPath), { recursive: true });
  writeFileSync(mcpPath, updated);
}

export function uninstallJunieMcpConfig(env: NodeJS.ProcessEnv): void {
  const mcpPath = junieMcpPath(env);
  if (!existsSync(mcpPath)) return;
  try {
    const existing = readFileSync(mcpPath, 'utf8');
    if (hasMcpServer(existing) && isConcordServerOwned(existing)) {
      writeFileSync(mcpPath, removeMcpServer(existing));
    }
  } catch {
    // Unreadable or malformed config is left untouched.
  }
}
