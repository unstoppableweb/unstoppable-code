/**
 * Which archive surface `CoworkArchiveOverlay` shows for a mount, as pure
 * selectors plus one hook. The overlay covers the whole panel grid
 * (`absolute inset-0`), so the Cowork page also reads
 * {@link useCoworkArchiveOverlayOpen} to report its grid as hidden while an
 * archive view is up.
 */
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { useActiveBotProjectId } from '@/lib/bots/active-bot';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

/** The mount that owns an overlay: the Cowork page or the App Advisor. */
export type CoworkArchiveOverlaySurface = 'cowork' | 'app-advisor';

function belongsToSurface(
  workspaceId: string,
  surface: CoworkArchiveOverlaySurface,
  shownBotProjectId: string,
): boolean {
  if (surface === 'app-advisor') {
    // The Bot renderer hosts every Bot (BOTS-09): its overlay shows the
    // archive of the Bot it shows, never another Bot's or a Cowork one.
    return isBotProjectId(workspaceId) && workspaceId === shownBotProjectId;
  }
  return !isBotProjectId(workspaceId) && isCoworkChatTarget(workspaceId);
}

/**
 * The archived work-entry container viewer this surface renders, or `null`.
 * Gated on the owning workspace (synchronously known), never on a loaded
 * summary, so the overlay neither waits for summaries nor drops early.
 * `shownBotProjectId` is the Bot the app-advisor surface shows; the Cowork
 * surface ignores it.
 */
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

/** The archived-items overview workspace this surface renders, or `null`. */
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

/** Whether this surface's archive overlay currently covers its panel grid. */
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
