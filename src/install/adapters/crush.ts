import { HARNESS_CONFIGS } from '../../domain/harness-config.js';
import {
  crushConfigInstalled,
  crushConfigPath,
  installCrushConfig,
  uninstallCrushConfig,
} from '../crush-config.js';
import type { AdapterReport } from './index.js';
import { atLeast, executablePath, run, versionTuple } from './probe.js';

/** `crush` on PATH, and whether it meets the baseline: Crush rejects hook events it does not know. */
function probeCrush(env: NodeJS.ProcessEnv): 'missing' | 'unsupported' | 'supported' {
  const executable = executablePath(HARNESS_CONFIGS.crush.executable, env);
  if (executable === undefined) return 'missing';
  const version = versionTuple(run(executable, ['--version'], env).output);
  return version !== undefined && atLeast(version, HARNESS_CONFIGS.crush.minimumVersion)
    ? 'supported'
    : 'unsupported';
}

/** Crush's adapter status: the MCP server and hooks in its global `crush.json`. */
export function statusCrush(env: NodeJS.ProcessEnv): AdapterReport {
  const config = HARNESS_CONFIGS.crush;
  const probe = probeCrush(env);
  const path = crushConfigPath(env);
  let installed = false;
  try {
    installed = probe === 'supported' && crushConfigInstalled(env);
  } catch {
    // An unreadable or malformed file reads as not installed.
  }
  return {
    harness: config.name,
    detected: probe !== 'missing',
    status:
      probe === 'missing'
        ? 'not_detected'
        : probe === 'unsupported'
          ? 'unsupported_version'
          : installed
            ? 'installed'
            : 'action_required',
    monitor: config.monitor.kind,
    capabilities: installed ? [...config.installedCapabilities] : [],
    detail:
      probe === 'missing'
        ? 'Crush (crush) was not found on PATH.'
        : probe === 'unsupported'
          ? config.unsupportedDetail
          : installed
            ? config.installedDetail
            : `Crush needs the Concord MCP server and hooks in ${path}. Run \`concord setup\`.`,
    ...(installed ? { installedPath: path } : {}),
  };
}

/** Register Concord with a supported Crush; throws on a malformed `crush.json`. */
export function installCrush(env: NodeJS.ProcessEnv): void {
  if (probeCrush(env) === 'supported') installCrushConfig(env);
}

/** Remove Concord's entries, leaving a malformed or unreadable file untouched. */
export function uninstallCrush(env: NodeJS.ProcessEnv): void {
  try {
    uninstallCrushConfig(env);
  } catch {
    // Leave malformed or unreadable Crush config untouched and continue cleanup.
  }
}
