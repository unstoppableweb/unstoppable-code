import { Surface } from '@canopy/ui-shared/components';
import { useCallback, useEffect, type JSX, type ReactNode } from 'react';
import {
  Button,
  DelayedLoadingPlaceholder,
  Skeleton,
} from '@canopy/ui-shared/components';
import { useShallow } from 'zustand/react/shallow';
import type { StandaloneChatMeta } from '@canopy/desktop-shared/types';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useActiveBotProjectId } from '@/lib/bots/active-bot';
import {
  selectArchivedOverviewWorkspaceForSurface,
  selectArchivedViewerForSurface,
  type CoworkArchiveOverlaySurface,
} from './coworkArchiveOverlayState';
import { StandaloneArchiveViewer } from '@/components/standalone-chat/StandaloneArchiveViewer';
import { ArchivedContainerView } from '@/components/archive/ArchivedContainerView';
import { MoreWorktreesOverviewPage } from '../archive/MoreWorktreesOverviewPage';
import { ArchivedContainersOverviewPage } from '@/components/archive/ArchivedContainersOverviewPage';
import { CloudArchivedTasksPage } from '@/cloud-chats/CloudArchivedTasksPage';
import { isWebCoreScope } from '@/lib/chat-authority';

const SUMMARY_LOADING = '__loading__';

const SAMPLE_ARCHIVE_TIME = '2026-01-01T12:00:00.000Z';

const SAMPLE_ARCHIVE_META: StandaloneChatMeta = {
  id: 'archive-skeleton',
  title: 'Fix the flaky checkout test',
  description: '',
  createdAt: SAMPLE_ARCHIVE_TIME,
  archivedAt: SAMPLE_ARCHIVE_TIME,
};

const SAMPLE_ARCHIVE_SUMMARY =
  'The retry test raced the payment stub. It now waits on the settled event instead of a fixed timeout, and the suite passes.';

export interface CoworkArchiveOverlayProps {
  surface?: CoworkArchiveOverlaySurface;
  leading?: ReactNode;
}

export function CoworkArchiveOverlay({
  surface = 'cowork',
  leading,
}: CoworkArchiveOverlayProps = {}): JSX.Element | null {
  const shownBotProjectId = useActiveBotProjectId();
  const archivedEntryViewer = useArchivedContainersStore(
    useShallow((s) =>
      selectArchivedViewerForSurface(s.viewer, surface, shownBotProjectId),
    ),
  );
  const closeArchivedViewerToOverview = useArchivedContainersStore(
    (s) => s.closeViewerToOverview,
  );
  const closeArchivedOverview = useArchivedContainersStore(
    (s) => s.closeOverview,
  );
  const archivedOverviewWorkspaceId = useArchivedContainersStore((s) =>
    selectArchivedOverviewWorkspaceForSurface(
      s.overview,
      surface,
      shownBotProjectId,
    ),
  );
  const archiveOverlayChatId = useStandaloneChatStore(
    (s) => s.archiveOverlayChatId,
  );
  const activeSummary = useStandaloneChatStore((s) => s.activeSummary);
  const activeArchiveData = useStandaloneChatStore((s) => s.activeArchiveData);
  const activeChatProjectId = useStandaloneChatStore(
    (s) => s.activeChatProjectId,
  );
  const legacyArchivedLoaded = useStandaloneChatStore(
    (s) => s.legacyArchivedByProject[s.activeChatProjectId] !== undefined,
  );
  const activeMeta = useStandaloneChatStore((s): StandaloneChatMeta | null => {
    if (s.archiveOverlayChatId === null) {
      return null;
    }
    return (
      s.legacyArchivedByProject[s.activeChatProjectId]?.find(
        (chat) => chat.id === s.archiveOverlayChatId,
      ) ?? null
    );
  });
  const loadLegacyArchivedChats = useStandaloneChatStore(
    (s) => s.loadLegacyArchivedChats,
  );
  const closeArchiveOverlay = useStandaloneChatStore(
    (s) => s.closeArchiveOverlay,
  );

  const overlayOpen = archiveOverlayChatId !== null;
  useEffect(() => {
    if (overlayOpen && !legacyArchivedLoaded) {
      void loadLegacyArchivedChats(activeChatProjectId).catch(() => {});
    }
  }, [
    overlayOpen,
    legacyArchivedLoaded,
    loadLegacyArchivedChats,
    activeChatProjectId,
  ]);

  const handleClose = useCallback((): void => {
    closeArchiveOverlay();
  }, [closeArchiveOverlay]);

  if (archivedEntryViewer !== null) {
    return (
      <Surface
        variant="pane"
        dragRegion={false}
        className="absolute inset-0 z-30 flex flex-col"
        data-testid="cowork-archive-overlay"
      >
        <ArchivedContainerView
          leading={leading}
          workspaceId={archivedEntryViewer.workspaceId}
          containerId={archivedEntryViewer.containerId}
          onClose={closeArchivedViewerToOverview}
        />
      </Surface>
    );
  }

  if (archiveOverlayChatId === null) {
    if (archivedOverviewWorkspaceId === null) {
      return null;
    }
    return (
      <Surface
        variant="pane"
        dragRegion={false}
        className="absolute inset-0 z-30 flex flex-col"
        data-testid="cowork-archive-overlay"
      >
        {isWebCoreScope(archivedOverviewWorkspaceId) ? (
          <CloudArchivedTasksPage
            projectId={archivedOverviewWorkspaceId}
            onClose={closeArchivedOverview}
          />
        ) : surface === 'app-advisor' ? (
          <ArchivedContainersOverviewPage
            leading={leading}
            workspaceId={archivedOverviewWorkspaceId}
            surface={surface}
            onClose={closeArchivedOverview}
          />
        ) : (
          <MoreWorktreesOverviewPage
            key={archivedOverviewWorkspaceId}
            workspaceId={archivedOverviewWorkspaceId}
            onClose={closeArchivedOverview}
          />
        )}
      </Surface>
    );
  }

  return (
    <Surface
      variant="pane"
      dragRegion={false}
      className="absolute inset-0 z-30 flex flex-col"
      data-testid="cowork-archive-overlay"
    >
      <Surface
        variant="section"
        boundary="bottom"
        padding="compact-toolbar"
        className="flex shrink-0 justify-end"
      >
        <Button
          variant="ghost"
          size="compact"
          onClick={handleClose}
          data-testid="cowork-archive-overlay-close"
        >
          Back
        </Button>
      </Surface>
      {activeSummary === SUMMARY_LOADING ? (
        <DelayedLoadingPlaceholder slowNote="Still loading archive…">
          <Skeleton
            loading
            label="Loading archive"
            testId="cowork-archive-overlay-loading"
            className="flex min-h-0 flex-1 flex-col"
          >
            <StandaloneArchiveViewer
              summary={SAMPLE_ARCHIVE_SUMMARY}
              meta={SAMPLE_ARCHIVE_META}
              tab={null}
              legacySummaryOnly
            />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      ) : (
        <StandaloneArchiveViewer
          transcriptScope={activeArchiveData?.transcriptScope}
          summary={activeSummary}
          meta={activeMeta}
          tab={activeArchiveData?.tab ?? null}
          legacySummaryOnly={activeArchiveData?.legacySummaryOnly ?? true}
        />
      )}
    </Surface>
  );
}
