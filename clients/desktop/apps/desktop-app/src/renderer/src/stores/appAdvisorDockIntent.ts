import { create } from 'zustand';
import type { AppAdvisorWindowState } from '@canopy/desktop-shared/types';

interface AppAdvisorDockIntentState {
  readonly docked: boolean | null;
  readonly botId: string | null;
  readonly refusals: number;
  readonly refusedBotId: string | null;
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
            botId: null,
            refusals: state.refusals + 1,
            refusedBotId: state.botId,
          }
        : { docked: null, botId: docked ? state.botId : null },
    );
  };
}

export function appAdvisorShownBotReported(botId: string): void {
  if (useAppAdvisorDockIntentStore.getState().botId === botId) {
    useAppAdvisorDockIntentStore.setState({ botId: null });
  }
}
