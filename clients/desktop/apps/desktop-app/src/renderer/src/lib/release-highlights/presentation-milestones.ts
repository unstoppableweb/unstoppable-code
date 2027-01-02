import { subscribeAcceptedWorktreeTurns } from '@/components/onboarding-tips/homeSendEvents';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';

export interface PresentationMilestoneCallbacks {
  readonly onInteraction: () => void;
  readonly onMilestone: () => void;
  readonly onAcceptedTurn: () => void;
  readonly watchAcceptedTurns: boolean;
}

export function watchPresentationMilestones(
  callbacks: PresentationMilestoneCallbacks,
): () => void {
  const unsubscribeNavigation = useNavigationStore.subscribe(
    (state, previous): void => {
      if (state.activePage === previous.activePage) return;
      callbacks.onInteraction();
      if (state.activePage === 'home') callbacks.onMilestone();
    },
  );
  const unsubscribeSelection = useChatStore.subscribe(
    (state, previous): void => {
      const next = state.selectedWorktree;
      const prior = previous.selectedWorktree;
      if (
        next === prior ||
        (next?.projectId === prior?.projectId &&
          next?.worktreeId === prior?.worktreeId)
      )
        return;
      callbacks.onInteraction();
    },
  );
  let unsubscribeSends = (): void => undefined;
  if (callbacks.watchAcceptedTurns) {
    unsubscribeSends = subscribeAcceptedWorktreeTurns((): void => {
      unsubscribeSends();
      callbacks.onAcceptedTurn();
    });
  }
  return (): void => {
    unsubscribeNavigation();
    unsubscribeSelection();
    unsubscribeSends();
  };
}
