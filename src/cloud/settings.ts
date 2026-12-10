import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { stripBom } from '../config/text.js';

import { concordDir, userHome } from '../config/paths.js';

/**
 * Where Concord Cloud mode is configured, all of it per user and machine:
 *
 * - **Credentials** (`~/.concord/credentials.json`, mode 0600) — the API URL and
 *   key. Never in a repository: `.mcp.json` and friends are usually committed,
 *   and a key must not ride along.
 * - **Machine** (`~/.concord/machine.json`) — this machine's identity.
 * - **Link** — `cloudLink` in `~/.concord/config.json`; see `cloud/target.ts`.
 *
 * Nothing in a repository configures the cloud. Before 0.17 a repository could
 * hold its own link or local choice in `.concord/cloud.json`; that file is now
 * ignored, and `concord doctor` points it out.
 */

const oauthTokensSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  /** Epoch milliseconds. */
  expiresAt: z.number().int(),
  clientId: z.string().min(1),
  tokenEndpoint: z.url(),
});
export type OAuthTokens = z.infer<typeof oauthTokensSchema>;

/**
 * An API key (CI, headless machines), or the tokens a browser login obtained.
 * Either way the file is private to this user; see `cloud/tokens.ts` for how
 * a request gets its bearer token from it.
 */
const credentialsSchema = z.union([
  z.object({ apiUrl: z.url(), apiKey: z.string().min(1) }),
  z.object({ apiUrl: z.url(), oauth: oauthTokensSchema }),
]);
export type CloudCredentials = z.infer<typeof credentialsSchema>;

export function credentialsPath(env: NodeJS.ProcessEnv): string {
  return join(userHome(env), '.concord', 'credentials.json');
}

/**
 * This machine, as Concord Cloud knows it: registered at login and sent with
 * every call, so agents resolve per machine as they do locally. Kept apart from
 * the credentials so logging out forgets the key but not the machine.
 */
const machineSchema = z.object({ machineKey: z.string().min(1) });

export function machinePath(env: NodeJS.ProcessEnv): string {
  return join(userHome(env), '.concord', 'machine.json');
}

export function readMachineKey(env: NodeJS.ProcessEnv): string | undefined {
  return readJson(machinePath(env), machineSchema)?.machineKey;
}

/**
 * This machine's key, minted and saved the first time one is needed. Created
 * exclusively, by linking a complete file into place, so two first logins at
 * once agree on one key: the loser reads the winner's.
 */
export function ensureMachineKey(
  env: NodeJS.ProcessEnv,
  mint: () => string,
  link: (from: string, to: string) => void = linkSync,
): string {
  const saved = readMachineKey(env);
  if (saved !== undefined) return saved;

  const path = machinePath(env);
  const machineKey = mint();
  const content = `${JSON.stringify({ machineKey }, null, 2)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, content, { mode: 0o644 });
  try {
    link(temporary, path);
  } catch {
    const winner = readMachineKey(env);
    if (winner !== undefined) return winner;
    // A damaged file is replaced, but one that cannot be read may hold this
    // machine's real key, so it is left alone rather than overwritten.
    if (existsSync(path)) {
      try {
        readFileSync(path);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot read ${path}, this machine's identity: ${reason}`, {
          cause: error,
        });
      }
    }
    // No hard links here (exFAT, some network shares), or a damaged file in
    // the way: a rename still publishes a complete file, replacing a damaged
    // one. Two first logins at the very same moment on such a filesystem may
    // register one machine twice, which is harmless; whichever key is saved
    // is the one every later login uses.
    renameSync(temporary, path);
    return readMachineKey(env) ?? machineKey;
  } finally {
    rmSync(temporary, { force: true });
  }
  return machineKey;
}

/** A repository's link or local choice from before 0.17, which nothing reads any more. */
export function obsoleteLinkPath(repoRoot: string): string {
  return join(concordDir(repoRoot), 'cloud.json');
}

/** Reads a JSON file through a schema; a missing or unreadable file is absent. */
function readJson<T>(path: string, schema: z.ZodType<T>): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw: unknown = JSON.parse(stripBom(readFileSync(path, 'utf8')));
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Writes through a new file renamed into place: an interrupted write leaves the
 * old file whole, and a secret is never in a file anyone else can read, since
 * the new file is created with its mode rather than changed to it afterwards.
 */
function writeJson(path: string, value: object, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${String(process.pid)}.tmp`;
  rmSync(temporary, { force: true });
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode, flag: 'wx' });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function readCredentials(env: NodeJS.ProcessEnv): CloudCredentials | undefined {
  return readJson(credentialsPath(env), credentialsSchema);
}

export function writeCredentials(env: NodeJS.ProcessEnv, credentials: CloudCredentials): void {
  writeJson(credentialsPath(env), credentialsSchema.parse(credentials), 0o600);
}

/** Returns whether there were credentials to remove. */
export function removeCredentials(env: NodeJS.ProcessEnv): boolean {
  const path = credentialsPath(env);
  if (!existsSync(path)) return false;
  rmSync(path);
  return true;
}
