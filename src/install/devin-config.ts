import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { userHome } from '../config/paths.js';
import { hasJsoncMcpEntry, removeJsoncMcpEntry, upsertJsoncMcpEntry } from './jsonc-mcp-entry.js';

const DEVIN_ENTRY = { serversKey: 'mcpServers', kind: 'devin' } as const;

export function devinMcpConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  projectRoot?: string,
): string {
  if (projectRoot !== undefined) return join(projectRoot, '.devin', 'mcp_config.json');
  const appData = env['APPDATA']?.trim();
  return appData === undefined || appData === ''
    ? join(userHome(env), '.config', 'devin', 'mcp_config.json')
    : join(appData, 'devin', 'mcp_config.json');
}

/**
 * Devin starts its MCP servers with the environment it was launched from, so a
 * Devin started inside a Claude Code terminal carries `CLAUDE_CODE_SESSION_ID`.
 * Naming the kind keeps the server from adopting that session as its own; Devin
 * exposes no session id of its own, so the agent_id the hook hands the model is used.
 */
export function upsertDevinMcpConfig(text: string | undefined): string {
  return upsertJsoncMcpEntry(text, DEVIN_ENTRY);
}

export function removeDevinMcpConfig(text: string): string {
  return removeJsoncMcpEntry(text, DEVIN_ENTRY);
}

export function installDevinMcpConfig(
  env: NodeJS.ProcessEnv = process.env,
  projectRoot?: string,
): string {
  const path = devinMcpConfigPath(env, projectRoot);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  const next = upsertDevinMcpConfig(current);
  if (next !== current) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next, { mode: 0o600 });
  }
  return path;
}

export function devinMcpInstalled(
  env: NodeJS.ProcessEnv = process.env,
  projectRoot?: string,
): boolean {
  const path = devinMcpConfigPath(env, projectRoot);
  if (!existsSync(path)) return false;
  try {
    return hasDevinMcpServer(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
}

export function uninstallDevinMcpConfig(
  env: NodeJS.ProcessEnv = process.env,
  projectRoot?: string,
): string | undefined {
  const path = devinMcpConfigPath(env, projectRoot);
  if (!existsSync(path)) return undefined;
  const current = readFileSync(path, 'utf8');
  const next = removeDevinMcpConfig(current);
  if (next === current) return undefined;
  writeFileSync(path, next);
  return path;
}

export function hasDevinMcpServer(text: string): boolean {
  return hasJsoncMcpEntry(text, DEVIN_ENTRY);
}
