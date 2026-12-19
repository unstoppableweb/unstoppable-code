import { create } from 'zustand';
import type { AppAdvisorWindowState } from '@canopy/desktop-shared/types';

/**
 * What this window last asked of the docked Bot page, until main answers.
 * Main answers an open or close asynchronously, and the Bot renderer reports
 * the Bot it shows later still, so navigation history reads the request
 * rather than the stale state in between: the Bot page is a history step,
 * and the moment between two answers must not become one.
 */
interface AppAdvisorDockIntentState {
  /**
   * The placement the latest open or close asked for, until main answers
   * it: true for a docked open, false for a close. Null when none waits.
   */
  readonly docked: boolean | null;
  /**
   * The Bot the latest docked open named, until the Bot renderer reports it
   * shows that Bot or the page leaves the dock. Null when none waits.
   */
  readonly botId: string | null;
  /**
   * Counts docked opens main answered without docking the page (a Bot
   * archived or deleted since, a failed request), with the Bot the latest
   * one named, so history can drop the step that open recorded.
   */
  readonly refusals: number;
  readonly refusedBotId: string | null;
  /** Counts the open and close requests made, so a wait can end on a newer one. */
  readonly requests: number;
}

export const useAppAdvisorDockIntentStore = create<AppAdvisorDockIntentState>(
  () => ({
    docked: null,
    botId: null,
    refusals: 0,
    refusedBotId: null,
    requests: 0,
  }),
);

let latestRequest = 0;

/**
 * Records a docked open (with the Bot it names, if any) or a close. Call the
 * returned function with main's answer, or with null when the request
 * failed; only the latest request's answer ends the wait.
 */
export function beginAppAdvisorDockRequest(
  request:
    | { readonly docked: true; readonly botId?: string }
    | {
        readonly docked: false;
      },
): (answer: AppAdvisorWindowState | null) => void {
  latestRequest += 1;
  const token = latestRequest;
  const current = useAppAdvisorDockIntentStore.getState();
  useAppAdvisorDockIntentStore.setState({
    docked: request.docked,
    botId: request.docked ? (request.botId ?? current.botId) : null,
    requests: current.requests + 1,
  });
  return (answer): void => {
    if (token !== latestRequest) return;
    const docked = answer?.open === true && answer.layout === 'docked';
    useAppAdvisorDockIntentStore.setState((state) =>
      request.docked && !docked
        ? {
            docked: null,
            // A refused or failed open leaves no Bot to wait for.
            botId: null,
            refusals: state.refusals + 1,
            refusedBotId: state.botId,
          }
        : { docked: null, botId: docked ? state.botId : null },
    );
  };
}

/** The Bot renderer reported the Bot it shows. */
export function appAdvisorShownBotReported(botId: string): void {
  if (useAppAdvisorDockIntentStore.getState().botId === botId) {
    useAppAdvisorDockIntentStore.setState({ botId: null });
  }
}
