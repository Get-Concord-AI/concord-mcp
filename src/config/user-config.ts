import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { stripBom } from './text.js';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { CONCORD_DIR, userHome } from './paths.js';

/**
 * The machine-wide store: every repository that was never set up, plus
 * `general` for sessions outside any repository. Not `concord.db`, which is
 * what a session started in the home directory itself has always created.
 */
const GLOBAL_DB_FILENAME = 'global.db';
const USER_CONFIG_FILENAME = 'config.json';

const userConfigSchema = z
  .object({
    globalMode: z.boolean().optional(),
    globalRegistrations: z.array(z.string()).optional(),
    globalOpenclawFiles: z.array(z.string()).optional(),
    autoAdapters: z.boolean().optional(),
    cloudLink: z.boolean().optional(),
    wakeSessions: z.boolean().optional(),
    redactSecrets: z.boolean().optional(),
  })
  .loose();
/** The whole file as JSON, so settings this version does not know survive a write. */
const storedConfigSchema = z.record(z.string(), z.json());

/** The user's choices, from `~/.concord/config.json`. */
export interface UserConfig {
  /** Use the machine-wide store outside set-up repositories; undefined until asked. */
  readonly globalMode?: boolean;
  /** The user-level MCP registrations global mode added: the only ones it removes. */
  readonly globalRegistrations?: readonly string[];
  readonly globalOpenclawFiles?: readonly string[];
  /** Install or repair a harness's adapter when a session finds it missing; undefined until asked. */
  readonly autoAdapters?: boolean;
  /**
   * False after `concord cloud unlink`: signed in, but working locally. Absent
   * or true, a signed-in machine works through Concord Cloud.
   */
  readonly cloudLink?: boolean;
  /** False to leave closed sessions closed when another agent messages them (`cloud/wake.ts`). */
  readonly wakeSessions?: boolean;
  /** False to store and send credentials agents write as-is (`domain/secret-scan.ts`). */
  readonly redactSecrets?: boolean;
}

/** `~/.concord/`, home to the machine-wide store and the user's settings. */
export function userConcordDir(env: NodeJS.ProcessEnv): string {
  return join(userHome(env), CONCORD_DIR);
}

export function globalDatabasePath(env: NodeJS.ProcessEnv): string {
  return join(userConcordDir(env), GLOBAL_DB_FILENAME);
}

function userConfigPath(env: NodeJS.ProcessEnv): string {
  return join(userConcordDir(env), USER_CONFIG_FILENAME);
}

/**
 * Read the user's settings. A missing or unreadable file reads as no choice
 * made: hooks run on every tool call and must not fail on a hand-edited file.
 */
export function readUserConfig(env: NodeJS.ProcessEnv): UserConfig {
  try {
    const raw: unknown = JSON.parse(stripBom(readFileSync(userConfigPath(env), 'utf8')));
    const parsed = userConfigSchema.parse(raw);
    return {
      ...(parsed.globalMode === undefined ? {} : { globalMode: parsed.globalMode }),
      ...(parsed.globalRegistrations === undefined
        ? {}
        : { globalRegistrations: parsed.globalRegistrations }),
      ...(parsed.globalOpenclawFiles === undefined
        ? {}
        : { globalOpenclawFiles: parsed.globalOpenclawFiles }),
      ...(parsed.autoAdapters === undefined ? {} : { autoAdapters: parsed.autoAdapters }),
      ...(parsed.cloudLink === undefined ? {} : { cloudLink: parsed.cloudLink }),
      ...(parsed.wakeSessions === undefined ? {} : { wakeSessions: parsed.wakeSessions }),
      ...(parsed.redactSecrets === undefined ? {} : { redactSecrets: parsed.redactSecrets }),
    };
  } catch {
    return {};
  }
}

/**
 * Whether credentials agents write are redacted before they are stored or
 * sent (`domain/secret-scan.ts`): on unless `"redactSecrets": false`.
 */
export function secretRedactionEnabled(env: NodeJS.ProcessEnv): boolean {
  return readUserConfig(env).redactSecrets !== false;
}

/** Merge `update` into the user's settings, keeping any keys this version does not know. */
export function writeUserConfig(env: NodeJS.ProcessEnv, update: UserConfig): string {
  const path = userConfigPath(env);
  let current: z.infer<typeof storedConfigSchema> = {};
  try {
    current = storedConfigSchema.parse(JSON.parse(stripBom(readFileSync(path, 'utf8'))));
  } catch {
    // Missing or unreadable: start from the update alone.
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...current, ...update }, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  return path;
}
