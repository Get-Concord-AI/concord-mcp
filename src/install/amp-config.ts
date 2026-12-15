import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { userHome } from '../config/paths.js';
import { hasJsoncMcpEntry, removeJsoncMcpEntry, upsertJsoncMcpEntry } from './jsonc-mcp-entry.js';

/**
 * Amp's user-level registration of Concord's MCP server.
 *
 * Amp reads flat, `amp.`-prefixed keys from `~/.config/amp/settings.json` (or
 * `settings.jsonc`); stdio servers live under `amp.mcpServers`. Servers in a
 * workspace's `.amp/settings.json` wait for `amp mcp approve`, while user
 * settings run without approval, so Concord registers itself there.
 *
 * Amp hands its MCP servers no thread id, so the entry pins only the kind: an
 * Amp started from another harness's terminal must not adopt that harness's
 * inherited session id as its own.
 */
const AMP_ENTRY = { serversKey: 'amp.mcpServers', kind: 'amp' } as const;

/** Amp's user config directory: `~/.config/amp` on every platform. */
export function ampConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(userHome(env), '.config', 'amp');
}

/** The settings file Amp reads: an existing `settings.json`, else an existing `settings.jsonc`. */
export function ampSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const json = join(ampConfigDir(env), 'settings.json');
  if (existsSync(json)) return json;
  const jsonc = join(ampConfigDir(env), 'settings.jsonc');
  return existsSync(jsonc) ? jsonc : json;
}

/** The `amp` CLI on PATH, or Amp's config directory from an earlier run. */
export function ampDetected(executable: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return executable !== undefined || existsSync(ampConfigDir(env));
}

export function upsertAmpSettings(text: string | undefined): string {
  return upsertJsoncMcpEntry(text, AMP_ENTRY);
}

export function removeAmpSettings(text: string): string {
  return removeJsoncMcpEntry(text, AMP_ENTRY);
}

export function hasAmpMcpServer(text: string): boolean {
  return hasJsoncMcpEntry(text, AMP_ENTRY);
}

/** Register (or refresh) Concord in Amp's user settings; throws on a malformed file. */
export function installAmpConfig(env: NodeJS.ProcessEnv = process.env): string {
  const path = ampSettingsPath(env);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  const next = upsertAmpSettings(current);
  if (next !== current) {
    mkdirSync(dirname(path), { recursive: true });
    // Amp settings can hold MCP headers and tokens; a new file stays private.
    writeFileSync(path, next, { mode: 0o600 });
  }
  return path;
}

/** Remove Concord's entry; returns the path when the file changed. */
export function uninstallAmpConfig(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = ampSettingsPath(env);
  if (!existsSync(path)) return undefined;
  const current = readFileSync(path, 'utf8');
  const next = removeAmpSettings(current);
  if (next === current) return undefined;
  writeFileSync(path, next);
  return path;
}
