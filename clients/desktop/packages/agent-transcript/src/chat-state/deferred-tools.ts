// ---------------------------------------------------------------------------
// Reload lifecycle types
// ---------------------------------------------------------------------------

/**
 * Non-terminal progression states plus the successful terminal state
 * (`completed`). See {@link DeferredToolsReloadFailureOutcome} for the
 * unsuccessful terminal outcomes.
 *
 * ```text
 * idle → result_pending → ui_prepared → interrupting → enabling → resuming → completed
 * ```
 */
export type DeferredToolsReloadState =
  | 'idle'
  | 'result_pending'
  | 'ui_prepared'
  | 'interrupting'
  | 'enabling'
  | 'resuming'
  | 'completed';
