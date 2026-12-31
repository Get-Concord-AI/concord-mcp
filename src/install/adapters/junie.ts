import { HARNESS_CONFIGS } from '../../domain/harness-config.js';
import { junieConfigPath, junieHooksInstalled } from '../junie-hooks.js';
import { junieMcpStatus } from '../junie-config.js';
import type { AdapterReport } from './index.js';
import { atLeast, executablePath, run, versionTuple } from './probe.js';

/**
 * Junie's adapter status: the MCP server in `~/.junie/mcp/mcp.json` plus the
 * lifecycle hooks in `~/.junie/config.json`, gated on the version that
 * verified them.
 */
export function statusJunie(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): AdapterReport {
  const config = HARNESS_CONFIGS.junie;
  const executable = executablePath(config.executable, env);
  if (executable === undefined) {
    return {
      harness: config.name,
      detected: false,
      status: 'not_detected',
      monitor: config.monitor.kind,
      capabilities: [],
      detail: 'Junie CLI was not found on PATH.',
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
  const mcp = junieMcpStatus(env, platform);
  const mcpInstalled = mcp.state === 'installed';
  const hooksInstalled = junieHooksInstalled(env);
  const installed = mcpInstalled && hooksInstalled;
  const missing: string[] = [];
  if (mcp.state === 'missing') missing.push('the Concord MCP server is not registered');
  if (mcp.state === 'outdated') {
    const current = mcp.command === undefined ? 'no command' : `\`${mcp.command}\``;
    missing.push(
      `the Concord MCP server entry uses ${current}, but Junie cannot start it (it needs \`${mcp.expected}\`)`,
    );
  }
  if (!hooksInstalled) missing.push(`the lifecycle hooks are missing from ${junieConfigPath(env)}`);
  return {
    harness: config.name,
    detected: true,
    status: installed ? 'installed' : 'action_required',
    monitor: config.monitor.kind,
    capabilities: installed ? [...config.installedCapabilities] : ['pull', 'busy'],
    detail: installed
      ? `Concord MCP server and lifecycle hooks are registered with Junie (${junieConfigPath(env)}). Idle wake-up is not verified, so messages reach it only when a turn runs.`
      : `Junie needs repair: ${missing.join(' and ')}. ${
          mcp.state === 'outdated'
            ? 'Re-run `concord setup` to rewrite the server entry and install both.'
            : 'Run `concord setup` to install both.'
        }`,
  };
}
