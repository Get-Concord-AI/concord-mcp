import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { userHome } from '../config/paths.js';
import {
  CONCORD_SERVER_COMMAND,
  agentKindEnv,
  hasMcpServer,
  isConcordServerOwned,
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

export function junieMcpInstalled(env: NodeJS.ProcessEnv): boolean {
  const mcpPath = junieMcpPath(env);
  try {
    return existsSync(mcpPath) && hasMcpServer(readFileSync(mcpPath, 'utf8'));
  } catch {
    // An unreadable file — or a directory sitting at that path — means the
    // registration state is unknown, not a crash for `concord doctor`.
    return false;
  }
}

/**
 * The command Junie must spawn. Junie's MCP client is JVM-based, and
 * CreateProcess cannot resolve the bare npm shim name on Windows — only the
 *  batch shim npm writes next to it.
 */
export function junieServerCommand(): string {
  return process.platform === 'win32' ? CONCORD_SERVER_COMMAND + '.cmd' : CONCORD_SERVER_COMMAND;
}

export function installJunieMcpConfig(env: NodeJS.ProcessEnv): void {
  const mcpPath = junieMcpPath(env);
  if (existsSync(mcpPath)) {
    const existing = readFileSync(mcpPath, 'utf8');
    if (!hasMcpServer(existing)) {
      mkdirSync(dirname(mcpPath), { recursive: true });
      writeFileSync(
        mcpPath,
        upsertMcpServer(existing, undefined, junieMcpEnv(), junieServerCommand()),
      );
    }
  } else {
    mkdirSync(dirname(mcpPath), { recursive: true });
    writeFileSync(
      mcpPath,
      upsertMcpServer(undefined, undefined, junieMcpEnv(), junieServerCommand()),
    );
  }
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
