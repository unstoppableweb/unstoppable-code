/**
 * CAN-7228: an agent's `pipeline.save` presents the open workflow editor's
 * own Save, which reaches main through the same IPC as a person's click. Main
 * notes the agent's request, and within this window the editor save recorded
 * as the agent's never takes an agent's schedule over. On this computer that
 * is the save the open editor marks `agentRequestedSave`; its other saves
 * stay the person's (CAN-7409). Every save a Remote Control controller sends
 * in the window is the agent's, marked or not, since App Advisor may have
 * pressed that controller's editor.
 */
const AGENT_EDITOR_SAVE_WINDOW_MS = 60_000;

let agentSaveRequestedUntil = 0;

/** An agent asked the open workflow editor to save. */
export function noteAgentRequestedEditorSave(now = Date.now()): void {
  agentSaveRequestedUntil = now + AGENT_EDITOR_SAVE_WINDOW_MS;
}

/** Whether an editor save now is the one an agent asked for. */
export function agentRequestedEditorSavePending(now = Date.now()): boolean {
  return now < agentSaveRequestedUntil;
}

/**
 * Ends the agent's request once its save has an outcome. A save that stopped
 * to confirm its schedules keeps it, so the confirmed retry stays the
 * agent's; one never retried lapses with the window.
 */
export function endAgentRequestedEditorSave(): void {
  agentSaveRequestedUntil = 0;
}
