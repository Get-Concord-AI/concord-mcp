import { existsSync, readFileSync } from 'node:fs';

import { HARNESS_CONFIGS } from '../../domain/harness-config.js';
import { ampDetected, ampSettingsPath, hasAmpMcpServer } from '../amp-config.js';
import type { AdapterReport } from './index.js';

/** Amp's adapter status: a user-level MCP registration, with busy-only delivery. */
export function statusAmp(executable: string | undefined, env: NodeJS.ProcessEnv): AdapterReport {
  const config = HARNESS_CONFIGS.amp;
  const detected = ampDetected(executable, env);
  const path = ampSettingsPath(env);
  let installed = false;
  let detail = 'Amp needs the Concord MCP server under amp.mcpServers in its user settings.';
  if (detected && existsSync(path)) {
    try {
      installed = hasAmpMcpServer(readFileSync(path, 'utf8'));
    } catch {
      detail = `Amp settings in ${path} could not be read. Check the file and its permissions.`;
    }
  }
  return {
    harness: config.name,
    detected,
    status: !detected ? 'not_detected' : installed ? 'installed' : 'action_required',
    monitor: config.monitor.kind,
    capabilities: installed ? [...config.installedCapabilities] : [],
    detail: !detected
      ? 'Amp (amp) was not found on PATH and ~/.config/amp does not exist.'
      : installed
        ? config.installedDetail
        : detail,
    ...(installed ? { installedPath: path } : {}),
  };
}
