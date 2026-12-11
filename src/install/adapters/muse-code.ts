import { HARNESS_CONFIGS } from '../../domain/harness-config.js';
import { museCodeConfigInstalled } from '../muse-code-config.js';
import { executablePath, run, versionTuple, atLeast } from './probe.js';
import type { AdapterReport } from './index.js';

export function statusMuseCode(env: NodeJS.ProcessEnv): AdapterReport {
  const config = HARNESS_CONFIGS['muse-code'];
  const executable = executablePath(config.executable, env);
  if (executable === undefined) {
    return {
      harness: config.name,
      detected: false,
      status: 'not_detected',
      monitor: config.monitor.kind,
      capabilities: [],
      detail: 'Muse Code CLI was not found on PATH.',
    };
  }
  const version = versionTuple(run(executable, ['--version'], env).output);
  if (version === undefined || !atLeast(version, config.minimumVersion)) {
    return {
      harness: config.name,
      detected: true,
      status: 'unsupported_version',
      monitor: config.monitor.kind,
      capabilities: [],
      detail: config.unsupportedDetail,
    };
  }
  const installed = museCodeConfigInstalled(env);
  return {
    harness: config.name,
    detected: true,
    status: installed ? 'installed' : 'action_required',
    monitor: config.monitor.kind,
    capabilities: installed ? [...config.installedCapabilities] : ['pull', 'busy'],
    detail: installed
      ? config.installedDetail
      : 'Concord MCP server is not yet registered with Muse Code.',
  };
}
