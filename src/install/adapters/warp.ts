import { HARNESS_CONFIGS } from '../../domain/harness-config.js';
import { executablePath } from './probe.js';
import {
  installWarpUserConfigs,
  uninstallWarpUserConfigs,
  warpAppGlobalMcpPath,
  warpCliMcpPath,
  warpDetected,
  warpMcpFileState,
  warpProjectMcpPath,
  type WarpMcpFileState,
} from '../warp-config.js';
import type { AdapterReport } from './index.js';

const UNVERIFIED =
  'Live workflow calls are verified in a Linux sandbox. Session identity and idle delivery are unverified.';

function cliLimitation(platform: NodeJS.Platform): string {
  return platform === 'darwin'
    ? 'The Warp Agent CLI reads only its global MCP file, not project config.'
    : 'The Warp Agent CLI MCP path is unpublished on this platform, so Concord does not write one (unverified).';
}

function surfaceState(label: string, path: string, state: WarpMcpFileState): string {
  if (state.malformed) {
    return `${label} MCP config (${path}) is malformed and was left unchanged.`;
  }
  if (state.owned) return `${label} MCP config (${path}) is registered.`;
  if (state.present) {
    return `${label} MCP config (${path}) has a concord entry that is not Concord-owned, so setup left it unchanged.`;
  }
  return `${label} MCP config (${path}) is not registered.`;
}

/**
 * Warp adapter status.
 *
 * `installed` requires an auto-started surface: the Warp app global file, or
 * the macOS CLI file. A project file alone stays `action_required` because
 * Warp starts project servers only after a manual approval. The app and CLI
 * files are reported separately because either one can be registered alone.
 */
export function statusWarp(
  executable: string | undefined,
  env: NodeJS.ProcessEnv,
  repoRoot?: string,
  platform: NodeJS.Platform = process.platform,
): AdapterReport {
  const config = HARNESS_CONFIGS.warp;
  const detected = warpDetected(env, executable, platform);
  const limitation = `${UNVERIFIED} ${cliLimitation(platform)}`;
  const base = { harness: config.name, detected, monitor: config.monitor.kind };
  if (!detected) {
    return {
      ...base,
      status: 'not_detected',
      capabilities: [],
      detail: `Warp was not found on PATH and ~/.warp does not exist. ${limitation}`,
    };
  }

  const globalPath = warpAppGlobalMcpPath(env);
  const globalFile = warpMcpFileState(globalPath);
  const cliPath = warpCliMcpPath(env, platform);
  const cliFile = cliPath === undefined ? undefined : warpMcpFileState(cliPath);
  const projectFile =
    repoRoot === undefined ? undefined : warpMcpFileState(warpProjectMcpPath(repoRoot));
  const projectNote =
    projectFile?.owned === true
      ? 'Project .warp/.mcp.json is Concord-owned, but Warp starts project servers only after you approve them.'
      : undefined;
  const appState = surfaceState('Warp app', globalPath, globalFile);
  const cliState =
    cliPath === undefined || cliFile === undefined
      ? cliLimitation(platform)
      : surfaceState('Warp Agent CLI', cliPath, cliFile);
  const autoStartOwned = globalFile.owned || cliFile?.owned === true;
  const malformed =
    globalFile.malformed || cliFile?.malformed === true || projectFile?.malformed === true;

  if (!autoStartOwned && malformed) {
    return {
      ...base,
      status: 'error',
      capabilities: [],
      detail: `A Warp MCP file is malformed and was left unchanged. ${limitation}`,
    };
  }
  if (autoStartOwned) {
    const registered: string[] = [];
    if (globalFile.owned) registered.push(`Warp app MCP config (${globalPath})`);
    if (cliFile?.owned === true && cliPath !== undefined) {
      registered.push(`Warp Agent CLI MCP config (${cliPath})`);
    }
    const registeredPhrase = registered.join(' and ');
    const otherSurfaces = [
      globalFile.owned ? undefined : appState,
      cliFile?.owned === true ? undefined : cliState,
    ].filter((entry): entry is string => entry !== undefined);
    const installedPath = globalFile.owned ? globalPath : cliPath;
    return {
      ...base,
      status: 'installed',
      capabilities: [...config.installedCapabilities],
      detail: [
        `Concord is registered in ${registeredPhrase}.`,
        ...otherSurfaces,
        config.installedDetail,
        platform === 'darwin' ? cliLimitation(platform) : '',
      ]
        .filter((entry) => entry !== '')
        .join(' '),
      ...(installedPath === undefined ? {} : { installedPath }),
    };
  }

  const notes = [projectNote, appState, cliState].filter(
    (entry): entry is string => entry !== undefined,
  );
  return {
    ...base,
    status: 'action_required',
    capabilities: [],
    detail: `${notes.join(' ')} ${limitation}`,
  };
}

export function installWarpAdapter(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): void {
  installWarpUserConfigs(env, platform, executablePath(HARNESS_CONFIGS.warp.executable, env));
}

export function uninstallWarpAdapter(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): void {
  uninstallWarpUserConfigs(env, platform);
}
