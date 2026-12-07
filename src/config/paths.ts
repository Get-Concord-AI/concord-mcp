import { homedir } from 'node:os';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

/** Directory name that holds all Concord state within a repo. */
export const CONCORD_DIR = '.concord';

/** Filename of the SQLite source-of-truth database. */
export const DB_FILENAME = 'concord.db';

/** Prefix for path-backed workspace ids returned by the MCP surface. */
export const WORKSPACE_ID_PREFIX = 'ws_';

function canonicalPath(input: string): string {
  const absolute = resolve(input);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

function linkedWorktreePrimaryRoot(checkoutRoot: string): string | undefined {
  const gitEntry = join(checkoutRoot, '.git');
  if (!statSync(gitEntry).isFile()) {
    return undefined;
  }

  const pointer = /^gitdir:\s*(.+)$/iu.exec(readFileSync(gitEntry, 'utf8').trim());
  const gitDirValue = pointer?.[1]?.trim();
  if (gitDirValue === undefined || gitDirValue === '') {
    return undefined;
  }

  const gitDir = resolve(checkoutRoot, gitDirValue);
  const commonDirFile = join(gitDir, 'commondir');
  if (!existsSync(commonDirFile)) {
    return undefined;
  }

  const commonDirValue = readFileSync(commonDirFile, 'utf8').trim();
  if (commonDirValue === '') {
    return undefined;
  }

  const commonDir = resolve(gitDir, commonDirValue);
  if (basename(commonDir) === '.git') {
    return canonicalPath(dirname(commonDir));
  }
  return undefined;
}

/**
 * Walk upward from `startDir` looking for a `.git` entry and return the
 * canonical repository root. Linked worktrees follow their `gitdir` and
 * `commondir` metadata to the primary checkout so every worktree shares one
 * `.concord/` store. Falls back to `startDir` when no `.git` is found so
 * Concord still works outside a git repo.
 */
export function findRepoRoot(startDir: string): string {
  const start = canonicalPath(startDir);
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, '.git'))) {
      return linkedWorktreePrimaryRoot(dir) ?? dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return start;
    }
    dir = parent;
  }
}

/**
 * The checkout `startDir` is in: a linked worktree's own root, where
 * `findRepoRoot` would follow it to the primary checkout. File paths an agent
 * passes are inside the checkout it works in.
 */
export function findCheckoutRoot(startDir: string): string {
  const start = canonicalPath(startDir);
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return start;
    }
    dir = parent;
  }
}

function configuredRepoRoot(env: NodeJS.ProcessEnv): string | undefined {
  return [env['CONCORD_REPO_ROOT'], env['DEVIN_PROJECT_DIR'], env['CLAUDE_PROJECT_DIR']].find(
    (value) => value !== undefined && value.trim() !== '',
  );
}

/** The active checkout, using the same workspace selection as `resolveRepoRoot`. */
export function resolveCheckoutRoot(cwd: string, env: NodeJS.ProcessEnv): string {
  return findCheckoutRoot(configuredRepoRoot(env) ?? cwd);
}

/**
 * Resolve the repo root for the MCP server, whose own `process.cwd()` is
 * unreliable: when the server is registered at user scope it is launched from
 * wherever the client started, not the repo the agent is editing — so a claim
 * lands in one store while reads hit an empty repo-local `.concord/`. Prefer, in
 * order, explicit `CONCORD_REPO_ROOT`, Devin CLI's `DEVIN_PROJECT_DIR`, Claude Code's `CLAUDE_PROJECT_DIR`
 * (set in the server's env to the project root regardless of scope), then the
 * cwd. Each candidate is normalized through `findRepoRoot`, so the workspace
 * identity remains the root of the checkout even when a parent store exists.
 */
export function resolveRepoRoot(cwd: string, env: NodeJS.ProcessEnv): string {
  const configured = configuredRepoRoot(env);
  return configured === undefined ? findRepoRoot(cwd) : resolveExplicitRepoRoot(configured);
}

/**
 * Resolve and validate a root supplied explicitly by a caller. An existing
 * Concord store is itself a workspace boundary, even inside a git checkout;
 * otherwise roots normalize to their containing repository as before.
 */
export function resolveExplicitRepoRoot(input: string): string {
  if (input.trim() === '') {
    throw new Error('Workspace root must not be blank.');
  }
  const candidate = resolve(input);
  if (!existsSync(candidate)) {
    throw new Error(`Workspace root does not exist: ${candidate}`);
  }
  if (!statSync(candidate).isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${candidate}`);
  }
  return existsSync(databasePath(candidate)) ? canonicalPath(candidate) : findRepoRoot(candidate);
}

/** Return the stable, reversible id for a canonical workspace root. */
export function workspaceIdForRoot(repoRoot: string): string {
  return `${WORKSPACE_ID_PREFIX}${Buffer.from(canonicalPath(repoRoot), 'utf8').toString('base64url')}`;
}

function decodeWorkspaceId(workspaceId: string): string {
  if (!workspaceId.startsWith(WORKSPACE_ID_PREFIX)) {
    throw new Error(`Invalid workspace id: ${workspaceId}`);
  }
  const encoded = workspaceId.slice(WORKSPACE_ID_PREFIX.length);
  const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
  if (
    encoded === '' ||
    !isAbsolute(decoded) ||
    Buffer.from(decoded, 'utf8').toString('base64url') !== encoded
  ) {
    throw new Error(`Invalid workspace id: ${workspaceId}`);
  }
  return decoded;
}

/** Decode and validate a workspace id returned by `workspaceIdForRoot`. */
export function workspaceRootFromId(workspaceId: string): string {
  return resolveExplicitRepoRoot(decodeWorkspaceId(workspaceId));
}

/**
 * The checkout a workspace id names, without collapsing a linked worktree to
 * its primary root — or undefined when the id is not a Concord workspace id.
 * File paths an agent passes live inside that checkout, so callers that
 * relativize them need the worktree path `workspaceRootFromId` would lose.
 */
export function workspaceCheckoutPath(workspaceId: string): string | undefined {
  try {
    return decodeWorkspaceId(workspaceId);
  } catch {
    return undefined;
  }
}

/**
 * The `CONCORD_ALLOWED_ROOTS` allowlist as written: undefined when unset or
 * blank, else the trimmed non-empty entries — possibly an empty list, which
 * denies every workspace, exactly as `WorkspaceManager` treats it.
 */
export function allowedRootsFromEnv(env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = env['CONCORD_ALLOWED_ROOTS'];
  if (raw === undefined || raw.trim() === '') return undefined;
  return raw
    .split(delimiter)
    .map((root) => root.trim())
    .filter((root) => root !== '');
}

/** Absolute path to the `.concord/` directory for a given repo root. */
export function concordDir(repoRoot: string): string {
  return join(repoRoot, CONCORD_DIR);
}

/** Absolute path to the SQLite database for a given repo root. */
export function databasePath(repoRoot: string): string {
  return join(concordDir(repoRoot), DB_FILENAME);
}

/**
 * The user's home directory, honouring `HOME` and then `USERPROFILE` before
 * the OS default, so tests and unusual shells can point it elsewhere.
 */
export function userHome(env: NodeJS.ProcessEnv): string {
  const configured = env['HOME']?.trim();
  if (configured !== undefined && configured !== '') return configured;
  const profile = env['USERPROFILE']?.trim();
  return profile === undefined || profile === '' ? homedir() : profile;
}
