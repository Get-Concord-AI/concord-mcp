import { recordHookFailure } from '../../config/session-diagnostics.js';
import {
  renderGeminiAfterAgent,
  renderGeminiAfterTool,
  renderHookPayload,
  renderMonitorLines,
  renderVibeHookPayload,
  type DeliverableMessage,
} from '../../domain/pull-inbox.js';

/** Drain formats a hook prints, as opposed to a monitor or a script. */
export const HOOK_FORMATS: readonly string[] = [
  'post-tool-use',
  'stop',
  'pre-tool-use',
  'gemini-after-tool',
  'gemini-after-agent',
  'vibe',
];

export const DRAIN_FORMATS: readonly string[] = [
  'json',
  'monitor',
  'gemini-after-tool',
  'gemini-after-agent',
  'post-tool-use',
  'stop',
  'vibe',
  'pre-tool-use',
];

/** Writes drained messages in a hook's or a monitor's format. */
export function writeMessages(format: string, messages: readonly DeliverableMessage[]): void {
  if (format === 'json') {
    process.stdout.write(`${JSON.stringify(messages)}\n`);
    return;
  }
  if (format === 'monitor') {
    for (const line of renderMonitorLines(messages)) process.stdout.write(`${line}\n`);
    return;
  }
  if (format === 'gemini-after-tool') {
    process.stdout.write(renderGeminiAfterTool(messages));
    return;
  }
  if (format === 'gemini-after-agent') {
    process.stdout.write(renderGeminiAfterAgent(messages));
    return;
  }
  if (format === 'vibe') {
    process.stdout.write(renderVibeHookPayload(messages));
    return;
  }
  if (format === 'post-tool-use' || format === 'stop' || format === 'pre-tool-use') {
    process.stdout.write(renderHookPayload(format, messages));
    return;
  }
  throw new Error(`Unknown --format: ${format}`);
}

/** Keeps a Grok turn open once so the agent starts the monitor its plugin cannot. */
export function writeMonitorNudge(reason: string): void {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

/** A cloud failure in a hook: said once on stderr, never failing the session's turn. */
export function reportCloudFailure(detail: string): void {
  recordHookFailure(detail);
  process.stderr.write(`Concord Cloud could not be reached: ${detail}\n`);
}
