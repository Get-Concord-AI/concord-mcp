import { listenerNudge } from './listener-nudge.js';

/** BeforeAgent supplies tagged hook context once per prompt, not a new user turn. */
export function geminiMonitorContext(agentId: string, receiverIsActive: boolean): string {
  const instruction = listenerNudge(
    { eligible: true, receiverIsActive },
    'Start exactly one native background inbox monitor using `run_shell_command` with ' +
      `is_background: true: \`concord inbox watch --agent ${agentId} --provider gemini --once\`. ` +
      'When its completion is injected, answer the peer message and immediately start a fresh monitor.',
  );
  return instruction === undefined
    ? '{}'
    : JSON.stringify({
        hookSpecificOutput: { hookEventName: 'BeforeAgent', additionalContext: instruction },
      });
}
