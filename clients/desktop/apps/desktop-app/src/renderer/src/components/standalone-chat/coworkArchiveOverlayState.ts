import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { useActiveBotProjectId } from '@/lib/bots/active-bot';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export type CoworkArchiveOverlaySurface = 'cowork' | 'app-advisor';

function belongsToSurface(
  workspaceId: string,
  surface: CoworkArchiveOverlaySurface,
  shownBotProjectId: string,
): boolean {
  if (surface === 'app-advisor') {
    return isBotProjectId(workspaceId) && workspaceId === shownBotProjectId;
  }
  return !isBotProjectId(workspaceId) && isCoworkChatTarget(workspaceId);
}

export function selectArchivedViewerForSurface<
  Viewer extends { readonly workspaceId: string },
>(
  viewer: Viewer | null,
  surface: CoworkArchiveOverlaySurface,
  shownBotProjectId: string = APP_ADVISOR_PROJECT_ID,
): Viewer | null {
  if (viewer === null) return null;
  return belongsToSurface(viewer.workspaceId, surface, shownBotProjectId)
    ? viewer
    : null;
}

export function selectArchivedOverviewWorkspaceForSurface(
  overview: { readonly workspaceId: string } | null,
  surface: CoworkArchiveOverlaySurface,
  shownBotProjectId: string = APP_ADVISOR_PROJECT_ID,
): string | null {
  if (overview === null) return null;
  return belongsToSurface(overview.workspaceId, surface, shownBotProjectId)
    ? overview.workspaceId
    : null;
}

export function useCoworkArchiveOverlayOpen(
  surface: CoworkArchiveOverlaySurface,
): boolean {
  const shownBotProjectId = useActiveBotProjectId();
  const viewerOpen = useArchivedContainersStore(
    (s) =>
      selectArchivedViewerForSurface(s.viewer, surface, shownBotProjectId) !==
      null,
  );
  const overviewOpen = useArchivedContainersStore(
    (s) =>
      selectArchivedOverviewWorkspaceForSurface(
        s.overview,
        surface,
        shownBotProjectId,
      ) !== null,
  );
  const legacyChatOpen = useStandaloneChatStore(
    (s) => s.archiveOverlayChatId !== null,
  );
  return viewerOpen || overviewOpen || legacyChatOpen;
}
