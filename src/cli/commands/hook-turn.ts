import type { RecordedTurn } from '../../config/session-activity.js';
import { ASK_USER_TOOLS, eventName, type ObservedHook } from './inbox-observe.js';

/** Drain formats that run as a turn ends. */
const ENDING_FORMATS: readonly string[] = ['stop', 'gemini-after-agent'];

/** Whether a drain runs because the turn is ending, by its format or its hook. */
export function endsTurn(format: string, hook: ObservedHook | undefined): boolean {
  return ENDING_FORMATS.includes(format) || (hook !== undefined && eventName(hook) === 'Stop');
}

/** What a hook that only observes says of its session's turn; undefined when it says nothing. */
export function turnFromHook(hook: ObservedHook): RecordedTurn['state'] | undefined {
  switch (eventName(hook)) {
    case 'SessionStart':
      // Compaction restarts the session in the middle of a turn.
      return hook.source === 'compact' ? undefined : 'idle';
    case 'UserPromptSubmit':
    case 'PostToolUse':
      return 'working';
    case 'PreToolUse':
      return hook.tool_name !== undefined && ASK_USER_TOOLS.includes(hook.tool_name)
        ? 'idle'
        : 'working';
    case 'Stop':
      return 'idle';
    case 'SessionEnd':
      return 'ended';
    default:
      // A permission prompt among them: once allowed, its command may run for
      // long before the next hook, and must not look idle meanwhile.
      return undefined;
  }
}
