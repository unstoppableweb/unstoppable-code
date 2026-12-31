/**
 * Legacy startup/account-change flush entrypoints (CAN-1521).
 *
 * Since CAN-9905, core-daemon is the sole owner and writer of
 * `turn_feedback_outbox` and flushes queued turn ratings automatically on
 * daemon startup and on Cloud-account changes and confirmations. Electron main
 * neither reads nor writes the outbox file; these hooks stay as no-ops so
 * existing startup wiring requires no behavioral edits.
 */

/** No-op: core-daemon owns and flushes `turn_feedback_outbox` directly. */
export function flushTurnFeedbackOutbox(): Promise<void> {
  return Promise.resolve();
}

/** No-op: core-daemon flushes on its own Cloud-account change/confirm events. */
export function subscribeTurnFeedbackFlush(): () => void {
  return (): void => undefined;
}
