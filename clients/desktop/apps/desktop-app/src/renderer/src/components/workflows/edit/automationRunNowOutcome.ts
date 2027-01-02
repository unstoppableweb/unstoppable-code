import type { AutomationMutationResponse } from '@canopy/desktop-shared/types';

export type AutomationRunNowOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'started'; readonly runId: string }
  | {
      readonly kind: 'skipped';
      readonly runId: string;
      readonly message: string;
    };

export const RUN_NOW_SKIPPED_FALLBACK = 'Skipped, so nothing was started.';

export function runNowFailedMessage(name: string): string {
  return `Couldn't start ${name}.`;
}

const NONE: AutomationRunNowOutcome = { kind: 'none' };

function usableMessage(message: string | undefined): string | undefined {
  return message !== undefined && message.trim() !== '' ? message : undefined;
}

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
      return {
        kind: 'skipped',
        runId: run.id,
        message: usableMessage(run.error) ?? RUN_NOW_SKIPPED_FALLBACK,
      };
    case 'canceled':
    case 'missed':
      return NONE;
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}
