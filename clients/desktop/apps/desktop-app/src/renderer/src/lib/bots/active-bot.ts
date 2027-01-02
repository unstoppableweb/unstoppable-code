import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export function botProjectIdForScope(scopedWorkspaceId: string | null): string {
  return scopedWorkspaceId !== null && isBotProjectId(scopedWorkspaceId)
    ? scopedWorkspaceId
    : APP_ADVISOR_PROJECT_ID;
}

export function activeBotProjectId(): string {
  return botProjectIdForScope(
    useStandaloneChatStore.getState().scopedWorkspaceId,
  );
}

export function useActiveBotProjectId(): string {
  return useStandaloneChatStore((state) =>
    botProjectIdForScope(state.scopedWorkspaceId),
  );
}
