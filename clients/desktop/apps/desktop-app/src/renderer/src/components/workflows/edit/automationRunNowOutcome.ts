import type { AutomationMutationResponse } from '@canopy/desktop-shared/types';

/**
 * What the automation editor tells the person after Run now (CAN-8295).
 * `ok` reports the call, not whether a run started, so the run's status
 * decides. At most one outcome per reply.
 */
export type AutomationRunNowOutcome =
  /** Nothing new to say: the review modal opened, or no start to confirm. */
  | { readonly kind: 'none' }
  /** Refused, or the run it recorded failed: shown in the editor's notice. */
  | { readonly kind: 'error'; readonly message: string }
  /** A run started: confirmed, with a way to open it. */
  | { readonly kind: 'started'; readonly runId: string }
  /** A run was recorded as skipped: why, with a way to open it. */
  | {
      readonly kind: 'skipped';
      readonly runId: string;
      readonly message: string;
    };

export const RUN_NOW_SKIPPED_FALLBACK = 'Skipped, so nothing was started.';

/** Shown when a refusal or failed run carries no reason of its own. */
export function runNowFailedMessage(name: string): string {
  return `Couldn't start ${name}.`;
}

const NONE: AutomationRunNowOutcome = { kind: 'none' };

function usableMessage(message: string | undefined): string | undefined {
  return message !== undefined && message.trim() !== '' ? message : undefined;
}

/**
 * Classifies a Run now reply. `name` is the automation's name when Run now
 * was pressed, for a failure that names no reason.
 */
export function classifyAutomationRunNow(
  response: AutomationMutationResponse,
  name: string,
): AutomationRunNowOutcome {
  if (!response.ok) {
    return {
      kind: 'error',
      message: usableMessage(response.error) ?? runNowFailedMessage(name),
    };
  }
  const { run } = response;
  if (run === undefined) return NONE;
  const { status } = run;
  switch (status) {
    case 'success':
    case 'running':
      return { kind: 'started', runId: run.id };
    case 'failure':
      return {
        kind: 'error',
        message: usableMessage(run.error) ?? runNowFailedMessage(name),
      };
    case 'skipped':
      // Main keeps a skip's readable reason in `error`; `skipReason` is a code.
      return {
        kind: 'skipped',
        runId: run.id,
        message: usableMessage(run.error) ?? RUN_NOW_SKIPPED_FALLBACK,
      };
    // A cancel is not a start, and a manual run is never missed.
    case 'canceled':
    case 'missed':
      return NONE;
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}
