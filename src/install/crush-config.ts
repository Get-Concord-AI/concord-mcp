import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { userHome } from '../config/paths.js';
import {
  hooksInstalled,
  removeHooksConfig,
  upsertHooksConfig,
  type HooksConfigOps,
} from './hooks-config.js';
import {
  hasCurrentJsoncMcpEntry,
  removeJsoncMcpEntry,
  upsertJsoncMcpEntry,
} from './jsonc-mcp-entry.js';

/**
 * Concord's stdio server under `mcp` and its hooks under `hooks` in Crush's
 * global `crush.json`. Crush gives MCP servers no session id, so the entry
 * pins only the kind. A `crushrc` beside the file is never run or rewritten.
 */
const CRUSH_ENTRY = { serversKey: 'mcp', kind: 'crush', fields: { type: 'stdio' } } as const;

const CRUSH_HOOKS: HooksConfigOps = {
  configPath: crushConfigPath,
  commandPrefix: 'crush',
  label: 'Crush',
  events: ['SessionStart', 'PostToolUse', 'PostToolUseFailure', 'SessionEnd'],
  flat: true,
};

/** As Crush's `GlobalConfig()`: `$CRUSH_GLOBAL_CONFIG`, else `$XDG_CONFIG_HOME/crush`, else `~/.config/crush`. */
export function crushConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const global = env['CRUSH_GLOBAL_CONFIG'];
  if (global !== undefined && global !== '') return global;
  const xdg = env['XDG_CONFIG_HOME'];
  return join(xdg === undefined || xdg === '' ? join(userHome(env), '.config') : xdg, 'crush');
}

export function crushConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(crushConfigDir(env), 'crush.json');
}

export function upsertCrushConfig(text: string | undefined): string {
  return upsertHooksConfig(upsertJsoncMcpEntry(text, CRUSH_ENTRY), CRUSH_HOOKS);
}

export function removeCrushConfig(text: string): string {
  return removeJsoncMcpEntry(removeHooksConfig(text, CRUSH_HOOKS), CRUSH_ENTRY);
}

/**
 * Whether `crush.json` holds Concord's current stdio server and all of its hooks.
 * A `concord` entry with another command or type is not installed.
 */
export function crushConfigInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = crushConfigPath(env);
  return (
    existsSync(path) &&
    hasCurrentJsoncMcpEntry(readFileSync(path, 'utf8'), CRUSH_ENTRY) &&
    hooksInstalled(CRUSH_HOOKS, env)
  );
}

/** Register (or refresh) Concord in Crush's global config; throws on a malformed file. */
export function installCrushConfig(env: NodeJS.ProcessEnv = process.env): string {
  const path = crushConfigPath(env);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  const next = upsertCrushConfig(current);
  if (next !== current) {
    mkdirSync(dirname(path), { recursive: true });
    // crush.json can hold provider API keys; a new file stays private.
    writeFileSync(path, next, { mode: 0o600 });
  }
  return path;
}

/** Remove Concord's server and hooks; returns the path when the file changed. */
export function uninstallCrushConfig(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = crushConfigPath(env);
  if (!existsSync(path)) return undefined;
  const current = readFileSync(path, 'utf8');
  const next = removeCrushConfig(current);
  if (next === current) return undefined;
  writeFileSync(path, next);
  return path;
}
