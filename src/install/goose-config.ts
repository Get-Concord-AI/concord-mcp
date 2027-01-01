import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { z } from 'zod';
import { load } from 'js-yaml';

import { concordServerLaunch } from './server-launch.js';
import { editYamlFile, isBlankYaml } from './yaml-edit.js';
import { userHome } from '../config/paths.js';
import { agentKindEnv } from './mcp-config.js';

const EXTENSIONS_KEY = 'extensions';
const CONCORD_EXTENSION_KEY = 'concord-relay';

export function gooseConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const appData = env['APPDATA']?.trim();
  if (appData !== undefined && appData !== '') {
    return join(appData, 'Block', 'goose', 'config', 'config.yaml');
  }
  return join(userHome(env), '.config', 'goose', 'config.yaml');
}

const looseObjectSchema = z.record(z.string(), z.unknown());

type UnknownRecord = z.infer<typeof looseObjectSchema>;

function readConfig(path: string): UnknownRecord {
  if (!existsSync(path)) return {};
  const source = readFileSync(path, 'utf8');
  if (isBlankYaml(source)) return {};
  const parsed: unknown = load(source);
  if (parsed === null || parsed === undefined) return {};
  return looseObjectSchema.parse(parsed);
}

function writeConfig(path: string, config: UnknownRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, editYamlFile(path, config), { mode: 0o600 });
}

export function gooseConfigInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = gooseConfigPath(env);
  if (!existsSync(path)) return false;
  try {
    const config = readConfig(path);
    const extensions = config[EXTENSIONS_KEY];
    const parsedExtensions = looseObjectSchema.safeParse(extensions);
    if (!parsedExtensions.success) return false;

    const parsedEntry = looseObjectSchema.safeParse(parsedExtensions.data[CONCORD_EXTENSION_KEY]);
    return parsedEntry.success && parsedEntry.data['enabled'] === true;
  } catch {
    return false;
  }
}

export function installGooseMcpConfig(env: NodeJS.ProcessEnv = process.env): void {
  const path = gooseConfigPath(env);
  const config = readConfig(path);
  const currentExtensions = config[EXTENSIONS_KEY];

  const parsedExtensions =
    currentExtensions === undefined
      ? { success: true as const, data: {} }
      : looseObjectSchema.safeParse(currentExtensions);

  if (!parsedExtensions.success) {
    throw new Error('Goose extensions configuration must be a mapping.');
  }

  const nextExtensions: UnknownRecord = {
    ...parsedExtensions.data,
  };

  const { command, args } = concordServerLaunch();
  nextExtensions[CONCORD_EXTENSION_KEY] = {
    enabled: true,
    type: 'stdio',
    name: CONCORD_EXTENSION_KEY,
    description: 'Concord shared work-state for coding agents',
    cmd: command,
    args,
    // Goose names this key `envs`. Pinning the kind stops a Goose started from
    // another harness's shell from taking that harness's session as its own.
    envs: agentKindEnv('goose'),
    timeout: 300,
  };

  writeConfig(path, { ...config, [EXTENSIONS_KEY]: nextExtensions });
}

export function uninstallGooseConfig(env: NodeJS.ProcessEnv = process.env): void {
  const path = gooseConfigPath(env);
  if (!existsSync(path)) return;
  const config = readConfig(path);
  const extensions = config[EXTENSIONS_KEY];

  const parsedExtensions = looseObjectSchema.safeParse(extensions);
  if (!parsedExtensions.success) return;

  if (!(CONCORD_EXTENSION_KEY in parsedExtensions.data)) return;

  const next: UnknownRecord = {};
  for (const [key, value] of Object.entries(parsedExtensions.data)) {
    if (key === CONCORD_EXTENSION_KEY) continue;
    next[key] = value;
  }
  writeConfig(path, { ...config, [EXTENSIONS_KEY]: next });
}
