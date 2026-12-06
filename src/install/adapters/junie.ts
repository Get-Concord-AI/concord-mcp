import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { userHome } from '../../config/paths.js';
import { HARNESS_CONFIGS } from '../../domain/harness-config.js';
import { hasMcpServer } from '../mcp-config.js';
import type { AdapterReport } from './index.js';

/** Project-scoped Junie MCP config, written by `concord setup`. */
export function junieProjectMcpPath(repoRoot: string): string {
  return join(repoRoot, '.junie', 'mcp', 'mcp.json');
}

/** User-scoped Junie MCP config, written by global mode. */
export function junieUserMcpPath(env: NodeJS.ProcessEnv): string {
  return join(userHome(env), '.junie', 'mcp', 'mcp.json');
}

type FileState = 'present' | 'missing' | 'unreadable';

function readState(path: string): FileState {
  if (!existsSync(path)) return 'missing';
  try {
    return hasMcpServer(readFileSync(path, 'utf8')) ? 'present' : 'missing';
  } catch {
    return 'unreadable';
  }
}

function combine(left: FileState, right: FileState): FileState {
  if (left === 'unreadable' || right === 'unreadable') return 'unreadable';
  return left === 'present' || right === 'present' ? 'present' : 'missing';
}

function report(
  status: AdapterReport['status'],
  detail: string,
  capabilities: readonly string[] = [],
): AdapterReport {
  const config = HARNESS_CONFIGS.junie;
  return {
    harness: config.name,
    detected: status !== 'not_detected',
    status,
    monitor: config.monitor.kind,
    capabilities: [...capabilities],
    detail,
  };
}

/**
 * Junie's adapter status. Delivery is busy-only, so an installed Junie session
 * never reports idle reachability: idle wake-up is not verified.
 */
export function statusJunie(
  executable: string | undefined,
  repoRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AdapterReport {
  const config = HARNESS_CONFIGS.junie;
  if (executable === undefined) {
    return report('not_detected', 'Junie CLI was not found on PATH.');
  }
  const mcp = combine(
    repoRoot === undefined ? 'missing' : readState(junieProjectMcpPath(repoRoot)),
    readState(junieUserMcpPath(env)),
  );
  if (mcp === 'unreadable') {
    return report(
      'action_required',
      'Junie MCP settings could not be read. Check .junie/mcp/mcp.json and its permissions.',
    );
  }
  if (mcp === 'missing') {
    return report('action_required', 'Junie needs the Concord MCP server in .junie/mcp/mcp.json.');
  }
  return report('installed', config.installedDetail, config.installedCapabilities);
}
