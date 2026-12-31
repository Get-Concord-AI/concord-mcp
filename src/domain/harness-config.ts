/**
 * The verified delivery contract for every supported coding harness.
 *
 * Installation, diagnostics, endpoint registration, and generated agent
 * guidance all read this catalog. Keep harness-specific lifecycle knowledge
 * here rather than teaching each caller its own slightly different version.
 */

export const harnessNames = [
  'claude-code',
  'codex',
  'cursor',
  'gemini',
  'grok',
  'goose',
  'openclaw',
  'hermes',
  'antigravity',
  'copilot-cli',
  'devin',
  'opencode',
  'qwen',
  'kiro',
  'deepseek',
  'cline',
  'vibe',
  'amp',
  'junie',
  'warp',
] as const;
export type HarnessName = (typeof harnessNames)[number];

export const transports = ['pull', 'local-ipc', 'app-server'] as const;
export type Transport = (typeof transports)[number];

export const reaches = ['busy', 'idle'] as const;
export type Reach = (typeof reaches)[number];

export const deliveryCapabilities = ['pull', 'inject', 'steer'] as const;
export type DeliveryCapability = (typeof deliveryCapabilities)[number];

export interface EndpointCapability {
  transport: Transport;
  reach: readonly Reach[];
  operations: readonly DeliveryCapability[];
}

export type MonitorKind = 'native-monitor' | 'managed-controller' | 'harness-monitor';

export type MonitorLifecycle = 'native' | 'managed' | 'persistent' | 'one-shot';
export type MonitorCompletion = 'native' | 'controller' | 'shell-inject';

export interface HarnessMonitorConfig {
  kind: MonitorKind;
  lifecycle: MonitorLifecycle;
  completion: MonitorCompletion;
  /** CLI command; `<agent-id>` is supplied by the harness SessionStart hook. */
  command?: string;
  /** Whether the harness should own this as a background task. */
  background: boolean;
  verified: boolean;
  /** Native shell support is separate from whether completion can wake a turn. */
  backgroundShell?: {
    supported: boolean;
    completionStartsTurn: boolean;
  };
}

export interface HarnessConfig {
  name: HarnessName;
  executable: string;
  minimumVersion: readonly [number, number, number];
  defaultCapability: EndpointCapability;
  monitorCapability: EndpointCapability;
  monitor: HarnessMonitorConfig;
  /**
   * Whether Concord's installed hooks put waiting messages into the model's
   * context during a busy turn: after each tool call, or before each model
   * call. Where they do, Concord's own tool results leave messages to them.
   */
  midTurnDelivery: boolean;
  installedCapabilities: readonly string[];
  installedDetail: string;
  unsupportedDetail: string;
}

const busyPull: EndpointCapability = {
  transport: 'pull',
  reach: ['busy'],
  operations: ['pull', 'steer'],
};

const idlePull: EndpointCapability = {
  transport: 'pull',
  reach: ['busy', 'idle'],
  operations: ['pull', 'steer'],
};

const idleInject: EndpointCapability = {
  transport: 'pull',
  reach: ['busy', 'idle'],
  operations: ['pull', 'inject', 'steer'],
};

/** MCP registration without a verified hook. Reach stays empty so doctor does not claim busy or idle. */
const registeredPull: EndpointCapability = {
  transport: 'pull',
  reach: [],
  operations: ['pull'],
};

export const HARNESS_CONFIGS: Record<HarnessName, HarnessConfig> = {
  'claude-code': {
    name: 'claude-code',
    executable: 'claude',
    minimumVersion: [2, 1, 105],
    defaultCapability: idleInject,
    monitorCapability: idleInject,
    monitor: {
      kind: 'native-monitor',
      lifecycle: 'native',
      completion: 'native',
      background: true,
      verified: true,
    },
    midTurnDelivery: true,
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'Native plugin monitor can wake idle sessions; lifecycle hooks cover busy turns.',
    unsupportedDetail: 'Claude Code does not meet the verified plugin monitor baseline (2.1.105).',
  },
  codex: {
    name: 'codex',
    executable: 'codex',
    minimumVersion: [0, 147, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'managed-controller',
      lifecycle: 'managed',
      completion: 'controller',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: false },
    },
    midTurnDelivery: true,
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail: 'Managed app-server controller is available for turn/start and turn/steer.',
    unsupportedDetail: 'This Codex version lacks the verified app-server steering contract.',
  },
  cursor: {
    name: 'cursor',
    executable: 'cursor',
    minimumVersion: [3, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      command: 'concord inbox watch --agent <agent-id> --provider cursor --once',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    installedDetail:
      'A one-shot Cursor background Shell monitor can wake the agent with each message; lifecycle hooks register identity and provide stop-hook fallback.',
    unsupportedDetail:
      'Cursor does not meet the verified background Shell monitor baseline (3.0.0).',
  },
  gemini: {
    name: 'gemini',
    executable: 'gemini',
    minimumVersion: [0, 55, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'shell-inject',
      command: 'concord inbox watch --agent <agent-id> --provider gemini --once',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    midTurnDelivery: true,
    installedCapabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    installedDetail:
      'A one-shot Gemini background shell monitor injects its completion into the agent; lifecycle hooks provide busy-turn fallback. Start with `concord adapters gemini` so the monitor runs before the first prompt.',
    unsupportedDetail:
      'Gemini CLI does not meet the verified background shell injection baseline (0.55.0).',
  },
  grok: {
    name: 'grok',
    executable: 'grok',
    minimumVersion: [1, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'persistent',
      completion: 'native',
      command: 'concord inbox watch --agent <agent-id> --provider grok',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    midTurnDelivery: true,
    installedCapabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    installedDetail: 'Hooks cover busy turns; a Grok persistent monitor can wake idle sessions.',
    unsupportedDetail: 'Grok Build does not meet the verified hook/monitor baseline (1.0.0).',
  },
  goose: {
    name: 'goose',
    executable: 'goose',
    minimumVersion: [1, 52, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Concord MCP server is registered with Goose; durable inbox delivery is available.',
    unsupportedDetail: 'Goose does not meet the verified MCP baseline (1.52.0).',
  },
  openclaw: {
    name: 'openclaw',
    executable: 'openclaw',
    minimumVersion: [0, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: {
      transport: 'pull',
      reach: ['busy', 'idle'],
      operations: ['pull', 'inject'],
    },
    monitor: {
      kind: 'managed-controller',
      lifecycle: 'managed',
      completion: 'controller',
      background: false,
      verified: true,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Concord MCP is registered. Run concord adapters openclaw --agent <id> for live delivery through the Gateway.',
    unsupportedDetail: 'OpenClaw was not detected: no `openclaw` on PATH and no state directory.',
  },
  hermes: {
    name: 'hermes',
    executable: 'hermes',
    minimumVersion: [0, 22, 5],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'A Hermes pre_llm_call hook registers each session and tells it its agent and workspace ids; messages are delivered at the start of its next turn. Approve the hook when Hermes asks, or start Hermes once with `hermes --accept-hooks`.',
    unsupportedDetail: 'Hermes Agent must be v0.22.5 or newer.',
  },
  antigravity: {
    name: 'antigravity',
    executable: 'agy',
    minimumVersion: [1, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      command: 'concord inbox watch --agent <agent-id> --provider antigravity --once',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    midTurnDelivery: true,
    installedCapabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    installedDetail:
      'A one-shot Antigravity background command can wake the idle agent with each message; lifecycle hooks register identity and drain messages into busy turns.',
    unsupportedDetail: 'Antigravity executable not found or environment not detected.',
  },
  'copilot-cli': {
    name: 'copilot-cli',
    executable: 'copilot',
    minimumVersion: [1, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'managed-controller',
      lifecycle: 'managed',
      completion: 'controller',
      background: true,
      verified: true,
    },
    midTurnDelivery: true,
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'Sessions started with `concord adapters copilot` are steered and woken through the embedded server; plain `copilot` sessions get hook delivery after tool calls and at turn end.',
    unsupportedDetail: 'Copilot CLI does not meet the verified hooks baseline (1.0.0).',
  },
  devin: {
    name: 'devin',
    executable: 'devin',
    minimumVersion: [3000, 3, 0],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
      backgroundShell: { supported: true, completionStartsTurn: false },
    },
    midTurnDelivery: true,
    installedCapabilities: ['pull', 'steer', 'busy'],
    installedDetail:
      'Devin CLI hooks register sessions and inject inbox messages after tool calls, before stop, and on user prompts; background shells cannot wake an idle session.',
    unsupportedDetail: 'Devin CLI must be v3000.3 or newer for dedicated MCP config files.',
  },
  opencode: {
    name: 'opencode',
    executable: 'opencode',
    minimumVersion: [2, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'managed-controller',
      lifecycle: 'managed',
      completion: 'controller',
      background: true,
      verified: true,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'Sessions started with `concord adapters opencode` are steered and woken through the OpenCode server API; sessions opened any other way are identified from OpenCode request metadata and pull messages from the inbox.',
    unsupportedDetail: 'OpenCode must be v2.0.0 or newer for the mcp.servers config shape.',
  },
  qwen: {
    name: 'qwen',
    executable: 'qwen',
    minimumVersion: [0, 26, 4],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Qwen Code is registered with Concord. Idle wake-up is not verified, so messages reach it only when a turn runs.',
    unsupportedDetail: 'Qwen Code must be v0.26.4 or newer.',
  },
  kiro: {
    name: 'kiro',
    executable: 'kiro-cli',
    minimumVersion: [3, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'steer', 'busy'],
    installedDetail:
      'Kiro is registered with Concord; lifecycle hooks add messages on prompt submit, and anything sent after that waits in the durable inbox until the next prompt.',
    unsupportedDetail: 'Kiro lifecycle hooks need Kiro CLI V3 or Kiro IDE 1.0 or newer.',
  },
  deepseek: {
    name: 'deepseek',
    executable: 'dsh',
    minimumVersion: [0, 2, 2],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'DeepSeek Harness has a native MCP registration. Use a unique CONCORD_AGENT_ID per host and register/drain its durable inbox; idle wake-up is not verified.',
    unsupportedDetail: 'DeepSeek Harness MCP configuration was verified with 0.2.2-rc.1.',
  },
  cline: {
    name: 'cline',
    executable: 'cline',
    minimumVersion: [3, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Cline is registered with Concord through its global MCP settings; lifecycle hooks register each task and, in the VS Code extension, inject inbox messages on prompt submit. CLI sessions pull from the durable inbox; idle wake-up is not verified.',
    unsupportedDetail: 'Cline lifecycle hooks and MCP settings need Cline v3.0.0 or newer.',
  },
  vibe: {
    name: 'vibe',
    executable: 'vibe',
    // Hooks with a session_id payload and `[[mcp_servers]]` config are the
    // verified baseline; confirmed against Vibe 3.1.3.
    minimumVersion: [3, 1, 3],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: true,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Mistral Vibe is registered with Concord MCP and lifecycle hooks. Idle wake-up is not verified, so messages reach it only while a turn runs.',
    unsupportedDetail: 'Mistral Vibe must be v3.1.3 or newer.',
  },
  amp: {
    name: 'amp',
    executable: 'amp',
    minimumVersion: [0, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Amp is registered with Concord in its user settings. Amp gives MCP servers no thread id, so pass a stable agent_id such as amp:<name> on workflow calls; idle wake-up is not verified.',
    unsupportedDetail: 'Amp was not detected: no `amp` on PATH and no ~/.config/amp directory.',
  },
  junie: {
    name: 'junie',
    executable: 'junie',
    // Lifecycle hooks are Early Access only; 26.11.0 is the earliest Junie
    // release the hooks/MCP setup was verified against.
    minimumVersion: [26, 11, 0],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Concord MCP server and lifecycle hooks are registered with Junie. Idle wake-up is not verified, so messages reach it only when a turn runs.',
    unsupportedDetail: 'Junie does not meet the verified MCP baseline (26.11.0).',
  },
  warp: {
    name: 'warp',
    executable: 'warp',
    // A Linux sandbox live check ran against Warp Agent CLI 0.2026.12.09.08.19.
    // One release is not a baseline, so there is still no version floor.
    minimumVersion: [0, 0, 0],
    defaultCapability: registeredPull,
    monitorCapability: registeredPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    midTurnDelivery: false,
    installedCapabilities: ['pull'],
    installedDetail:
      'Concord is registered in Warp MCP config. Project-scoped servers do not auto-start, and peer delivery is unverified.',
    unsupportedDetail:
      'Warp has no verified version baseline, so Concord does not version-gate it.',
  },
};

const fallbackCapability: EndpointCapability = {
  transport: 'pull',
  reach: ['busy'],
  operations: ['pull'],
};

export function harnessConfigFor(provider: string): HarnessConfig | undefined {
  return Object.values(HARNESS_CONFIGS).find((config) => config.name === provider);
}

export function defaultCapabilityFor(provider: string): EndpointCapability {
  return harnessConfigFor(provider)?.defaultCapability ?? fallbackCapability;
}

export function configuredMonitorCapabilityFor(provider: string): EndpointCapability {
  return (
    harnessConfigFor(provider)?.monitorCapability ?? {
      ...fallbackCapability,
      reach: ['busy', 'idle'],
    }
  );
}

export function renderHarnessMonitorInstructions(): string {
  const cursor = HARNESS_CONFIGS.cursor.monitor.command ?? '';
  const gemini = HARNESS_CONFIGS.gemini.monitor.command ?? '';
  const grok = HARNESS_CONFIGS.grok.monitor.command ?? '';
  const antigravity = HARNESS_CONFIGS.antigravity.monitor.command ?? '';
  return `Replace <agent-id> with the id the SessionStart hook printed for this session.
A monitor may not inherit the session's environment, so it cannot work the id out itself.

In Grok Build, keep this session reachable while idle by starting one persistent
monitor for \`${grok}\`. Do not start a duplicate when that monitor is active.

In Cursor, start exactly one Cursor background Shell task for \`${cursor}\`.
Leave it active when the turn ends. When Cursor resumes you with its completion,
answer the emitted peer message and immediately start a fresh background monitor.

In Gemini CLI, start the exact monitor command supplied by the SessionStart hook
(\`${gemini}\`) with \`run_shell_command\` and \`is_background: true\`. Project
settings inject background completion into the agent. Answer the peer message,
then immediately start a fresh background monitor.

In Antigravity, start exactly one background command for \`${antigravity}\`
and end the turn without waiting on it. Its completion wakes the idle session:
answer the peer message, then immediately start a fresh background monitor.`;
}
