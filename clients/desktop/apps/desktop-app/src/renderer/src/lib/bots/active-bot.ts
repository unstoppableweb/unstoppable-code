/**
 * The Bot the Bot renderer shows (BOTS-09, owner decision D2: one renderer
 * hosts every Bot). The route is the scoped workspace of this renderer's
 * standalone chat store: the default Bot's `app-advisor` or a custom Bot's
 * `bot--<ULID>` project. Switching it re-scopes the store in place, so the
 * page never reloads and every Bot's chat state stays in memory.
 */
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

/** The Bot project a scoped workspace names; the default Bot otherwise. */
export function botProjectIdForScope(scopedWorkspaceId: string | null): string {
  return scopedWorkspaceId !== null && isBotProjectId(scopedWorkspaceId)
    ? scopedWorkspaceId
    : APP_ADVISOR_PROJECT_ID;
}

/** The project of the Bot this renderer shows, read once. */
export function activeBotProjectId(): string {
  return botProjectIdForScope(
    useStandaloneChatStore.getState().scopedWorkspaceId,
  );
}

/** The project of the Bot this renderer shows. */
export function useActiveBotProjectId(): string {
  return useStandaloneChatStore((state) =>
    botProjectIdForScope(state.scopedWorkspaceId),
  );
}
