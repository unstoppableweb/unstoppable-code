import { create } from 'zustand';
import type { AppAdvisorWindowState } from '@canopy/desktop-shared/types';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

const FIRST_JOB_CHAT_WAIT_MS = 10_000;
const CHAT_PAINT_MS = 300;

type FirstJobOpeningPhase =
  | 'importing'
  | 'sending'
  | 'shown'
  | 'failed'
  | 'retrying';

export interface FirstJobOpening {
  readonly chatId: string;
  readonly messageId: string;
  readonly text: string;
  readonly startedAt: number;
  readonly phase: FirstJobOpeningPhase;
  readonly retry?: () => void;
}

export const useFirstJobOpeningStore = create<{
  readonly opening: FirstJobOpening | null;
}>(() => ({ opening: null }));

export interface FirstJobOpeningControl {
  readonly isOnScreen: () => boolean;
  readonly sending: () => void;
  readonly failed: (retry: () => void) => void;
  readonly opened: (state: AppAdvisorWindowState) => void;
  readonly end: () => void;
}

let stopWaiting: (() => void) | null = null;

function endWaiting(): void {
  stopWaiting?.();
  stopWaiting = null;
}

function endOpening(): void {
  endWaiting();
  useFirstJobOpeningStore.setState({ opening: null });
}

function shownChatId(): unknown {
  const slice: unknown =
    useCurrentUiStateStore.getState().slices['appAdvisor.window'];
  return typeof slice === 'object' && slice !== null
    ? Reflect.get(slice, 'activeChatId')
    : undefined;
}

export function beginFirstJobOpening({
  chatId,
  messageId,
  text,
  phase: firstPhase,
  retry: retrying,
}: Omit<FirstJobOpening, 'startedAt'>): FirstJobOpeningControl {
  endWaiting();
  const owner = useWorkspaceContextStore.getState().accountEpoch;
  useFirstJobOpeningStore.setState({
    opening: {
      chatId,
      messageId,
      text,
      startedAt: Date.now(),
      phase: firstPhase,
      retry: retrying,
    },
  });
  const isOnScreen = (): boolean =>
    useFirstJobOpeningStore.getState().opening?.messageId === messageId;
  const unsubscribe = useWorkspaceContextStore.subscribe((state) => {
    if (!isOnScreen()) unsubscribe();
    else if (state.accountEpoch !== owner) {
      unsubscribe();
      endOpening();
    }
  });
  const show = (
    phase: FirstJobOpeningPhase,
    retry?: FirstJobOpening['retry'],
  ): void => {
    endWaiting();
    useFirstJobOpeningStore.setState(({ opening }) =>
      opening?.messageId === messageId
        ? { opening: { ...opening, phase, retry } }
        : {},
    );
  };
  const uncover = (): void => {
    show('shown');
    const timer = setTimeout(endOpening, CHAT_PAINT_MS);
    stopWaiting = (): void => clearTimeout(timer);
  };
  return {
    isOnScreen,
    sending: (): void => show('sending'),
    failed: (retry): void => show('failed', retry),
    end: (): void => {
      if (isOnScreen()) endOpening();
    },
    opened: ({ layout }): void => {
      if (!isOnScreen()) return;
      if (layout !== 'docked') {
        endOpening();
        return;
      }
      endWaiting();
      const timer = setTimeout(uncover, FIRST_JOB_CHAT_WAIT_MS);
      const stopReading = useCurrentUiStateStore.subscribe(() => {
        if (shownChatId() === chatId) uncover();
      });
      stopWaiting = (): void => {
        clearTimeout(timer);
        stopReading();
      };
      if (shownChatId() === chatId) uncover();
    },
  };
}

export function leaveFirstJobOpening(): void {
  if (useFirstJobOpeningStore.getState().opening !== null) endOpening();
}
