/** A harness supplies its own eligibility and evidence of a running listener.
 * Keep the decision independent of the app hosting the session and the hook's
 * output format; callers must deliver the result as hook feedback/context.
 */
export function listenerNudge(
  state: {
    readonly eligible: boolean;
    readonly receiverIsActive: boolean;
    readonly listenerInBackground?: boolean;
  },
  instruction: string,
): string | undefined {
  if (!state.eligible || state.receiverIsActive || state.listenerInBackground === true) {
    return undefined;
  }
  return 'Concord: this session is not watching for messages from other agents. ' + instruction;
}
