import { isReadableLegacyWorkflowArchiveScopeId } from '@canopy/protocol/chat-targets';
import {
  ActivityActionRow,
  ActivityCardState,
  Button,
  Dot,
  ErrorBanner,
  useInActivityCard,
} from '@canopy/ui-shared/components';
import {
  createContext,
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEventHandler,
  type JSX,
} from 'react';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type ArchivedChatSummary,
} from '@canopy/desktop-shared/types';
import { CHAT_UNIT_LABEL } from '@canopy/protocol';
import { Count } from '@canopy/ui-shared';
import { ArchiveIcon, CheckIcon } from '@canopy/ui-shared/icons/AppIcons';
import { TabContextMenu } from './TabContextMenu';
import {
  useChatStore,
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
} from '@/stores/chatStore';
import type { WorktreeChatOpenArchiveTranscriptDetail } from '@/stores/chatStore';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { getArchivedChatDisplayLabel } from '@/components/standalone-chat/chat-label';
import { ArchivedChatsPopover } from './ArchivedChatsPopover';
import { isChatScopeCommandBlocked } from '@/stores/chat/slices/revisioned';

const ArchivedChatsModal = lazy(() =>
  import('./ArchivedChatsModal').then((m) => ({
    default: m.ArchivedChatsModal,
  })),
);

const ArchivedChatTranscriptModal = lazy(() =>
  import('./ArchivedChatTranscriptModal').then((m) => ({
    default: m.ArchivedChatTranscriptModal,
  })),
);

const EMPTY_ARCHIVES: ArchivedChatSummary[] = [];

const WORKTREE_CHAT_OPEN_ARCHIVES_EVENT = 'canopy:worktree-chat-open-archives';

interface WorktreeChatOpenArchivesDetail {
  projectId?: string;
  worktreeId?: string;
}

function isWorktreeChatOpenArchivesDetail(
  value: unknown,
): value is WorktreeChatOpenArchivesDetail {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (
    'projectId' in value &&
    value.projectId !== undefined &&
    typeof value.projectId !== 'string'
  ) {
    return false;
  }
  if (
    'worktreeId' in value &&
    value.worktreeId !== undefined &&
    typeof value.worktreeId !== 'string'
  ) {
    return false;
  }
  return true;
}

function isWorktreeChatOpenArchiveTranscriptDetail(
  value: unknown,
): value is WorktreeChatOpenArchiveTranscriptDetail {
  return (
    typeof value === 'object' &&
    value !== null &&
    'projectId' in value &&
    typeof value.projectId === 'string' &&
    'worktreeId' in value &&
    typeof value.worktreeId === 'string' &&
    'chatId' in value &&
    typeof value.chatId === 'string'
  );
}

const ArchiveActionContext = createContext<JSX.Element | null>(null);

/** Only the trigger follows the visibility of the Actions section. */
export function ArchivedChatsAction(): JSX.Element | null {
  return useContext(ArchiveActionContext);
}

export interface ArchivedChatsControlProps {
  /** Keep archive events and dialogs mounted around this workspace. */
  children?: JSX.Element;
  /**
   * Optional scope override. When provided, the control lists and mutates
   * archives for this `(projectId, worktreeId)` instead of the globally
   * selected worktree, and skips the App Advisor slice + global open events
   * (only the primary unscoped instance reports/handles those). Mirrors
   * ChatTabBar's `scope` semantics.
   */
  scope?: { projectId: string; worktreeId: string };
  /**
   * Extra classes for the control's root.
   *
   * Callers must not wrap this control in a positioning div: it renders
   * NOTHING when the worktree has no archived chats, and an empty wrapper
   * still consumes a flex `gap` from its parent — which is exactly how the
   * header's status region ended up 8px further from the action buttons than
   * the buttons are from each other.
   */
  className?: string;
  /**
   * Which edge the hover popover anchors to (default `'right'`, opening
   * down-and-left). Pass `'left'` when the control sits at a container's left
   * edge so the popover opens down-and-right and is not clipped by the window.
   */
  popoverAlign?: 'left' | 'right';
  /**
   * Marks this instance as the app's PRIMARY archived-chats surface even when
   * `scope` is provided: it handles the global open-archives events and
   * reports the App Advisor `chat.archivedChats` UI-state slice. Exactly one
   * mounted instance may set this (the main worktree);
   * secondary scoped instances (plan-explore modal, cowork, popouts) omit it.
   */
  primarySurface?: boolean;
}

/**
 * The Activity row opens the full archive list directly. Standalone archive
 * icons also preview recent chats on hover. Both support the unread menu
 * and the read-only transcript viewer.
 * Hides the trigger while the scoped worktree has no archived chats.
 */
export const ArchivedChatsControl = memo(function ArchivedChatsControl({
  scope,
  children,
  popoverAlign = 'right',
  primarySurface = false,
  className = '',
}: ArchivedChatsControlProps = {}): JSX.Element | null {
  const inCard = useInActivityCard() || children !== undefined;
  const hasScopedSelection = scope != null;
  const scopedProjectId = scope?.projectId;
  const scopedWorktreeId = scope?.worktreeId;
  const worktreeKey = useChatStore((s) => {
    const sel = scope ?? s.selectedWorktree;
    if (!sel) return '';
    return `${sel.projectId}/${sel.worktreeId}`;
  });
  const storedSummaries = useChatStore((s) => {
    const sel = scope ?? s.selectedWorktree;
    if (!sel) return EMPTY_ARCHIVES;
    const key = `${sel.projectId}/${sel.worktreeId}`;
    return s.archivedChats[key] ?? EMPTY_ARCHIVES;
  });
  const archivedChatsLoaded = useChatStore((s) => {
    const sel = scope ?? s.selectedWorktree;
    if (!sel) return false;
    const key = `${sel.projectId}/${sel.worktreeId}`;
    return Object.prototype.hasOwnProperty.call(s.archivedChats, key);
  });
  const loadArchivedChats = useChatStore((s) => s.loadArchivedChats);
  const restoreArchivedChat = useChatStore((s) => s.restoreArchivedChat);
  const summarizeArchivedChat = useChatStore((s) => s.summarizeArchivedChat);
  const markArchivedChatRead = useChatStore((s) => s.markArchivedChatRead);
  const markAllArchivedChatsRead = useChatStore(
    (s) => s.markAllArchivedChatsRead,
  );
  const selectedWorktree = useChatStore((s) => s.selectedWorktree);
  const archiveTarget = scope ?? selectedWorktree;
  const readOnlyArchive =
    archiveTarget?.projectId === PIPELINE_EDITOR_PROJECT_ID &&
    isReadableLegacyWorkflowArchiveScopeId(archiveTarget.worktreeId);
  const archivedSummaries = useMemo(
    () =>
      readOnlyArchive
        ? storedSummaries.map((summary) => ({ ...summary, unread: false }))
        : storedSummaries,
    [readOnlyArchive, storedSummaries],
  );
  const restoreBlocked = useChatStore((state) => {
    const target = scope ?? state.selectedWorktree;
    return (
      target?.projectId === PIPELINE_EDITOR_PROJECT_ID &&
      isChatScopeCommandBlocked(state, target.projectId, target.worktreeId)
    );
  });
  const restoreDisabled = readOnlyArchive || restoreBlocked;
  // The handoff helper uses a worktree checkout and an unsealed audit transcript.
  const canSummarize =
    (scope ?? selectedWorktree)?.projectId !== PIPELINE_EDITOR_PROJECT_ID;
  // Archive surfacing: hover popover + full modal, plus per-chat in-flight
  // tracking so the row actions can show spinners and disable while the async
  // restore/summarize calls run.
  const [archivePopoverOpen, setArchivePopoverOpen] = useState(false);
  const [archiveModalOpen, setArchiveModalOpen] = useState(false);
  const archiveViewVersion = useRef(0);
  const openArchiveModal = useCallback((): void => {
    archiveViewVersion.current += 1;
    setArchivePopoverOpen(false);
    setArchiveModalOpen(true);
  }, []);
  // Right-click menu on the archive icon ("Mark all as read").
  const [archiveMenu, setArchiveMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  // Read-only transcript viewer state. `viewerChatId` is the archived chat being
  // viewed; `viewerFromModal` records whether it was opened from the archive
  // list modal, so closing the viewer can return to that list.
  const [viewerChatId, setViewerChatId] = useState<string | null>(null);
  const [viewerFromModal, setViewerFromModal] = useState(false);
  const [summarizingIds, setSummarizingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [restoringIds, setRestoringIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [restoreFailure, setRestoreFailure] = useState<{
    chatId: string;
    worktreeKey: string;
    version: number;
  } | null>(null);

  // Ensure the worktree's archive list is loaded when the control mounts or
  // changes worktrees (eager hydration covers startup; this covers later
  // navigation). Reading `selectedWorktree` via `getState` keeps the effect
  // keyed on the stable `worktreeKey` string rather than object identity.
  useEffect(() => {
    const sel = hasScopedSelection
      ? {
          projectId: scopedProjectId as string,
          worktreeId: scopedWorktreeId as string,
        }
      : useChatStore.getState().selectedWorktree;
    if (!sel) return;
    void loadArchivedChats(sel.projectId, sel.worktreeId);
  }, [
    worktreeKey,
    hasScopedSelection,
    scopedProjectId,
    scopedWorktreeId,
    loadArchivedChats,
  ]);

  // Close the archive popover/modal when there is nothing left to show (e.g.
  // the last archived chat was restored).
  useEffect(() => {
    if (archivedSummaries.length === 0) {
      setArchivePopoverOpen(false);
      setArchiveModalOpen(false);
      setViewerChatId(null);
    }
  }, [archivedSummaries.length]);

  // If the chat being viewed is no longer in the archive list (restored, or its
  // worktree changed), drop the viewer so it cannot reference a missing entry.
  useEffect(() => {
    if (
      viewerChatId !== null &&
      !archivedSummaries.some((summary) => summary.chatId === viewerChatId)
    ) {
      setViewerChatId(null);
    }
  }, [viewerChatId, archivedSummaries]);

  useEffect(() => {
    if (scope && !primarySurface) return;

    const handleOpenArchives = (event: Event): void => {
      if (!(event instanceof CustomEvent)) {
        return;
      }
      const detail: unknown = event.detail;
      if (!isWorktreeChatOpenArchivesDetail(detail)) {
        return;
      }
      const sel = scope ?? useChatStore.getState().selectedWorktree;
      if (!sel) return;
      if (detail?.projectId && detail.projectId !== sel.projectId) {
        return;
      }
      if (detail?.worktreeId && detail.worktreeId !== sel.worktreeId) {
        return;
      }

      void loadArchivedChats(sel.projectId, sel.worktreeId).then((): void => {
        const nextSummaries =
          useChatStore.getState().archivedChats[
            `${sel.projectId}/${sel.worktreeId}`
          ] ?? EMPTY_ARCHIVES;
        if (nextSummaries.length === 0) return;
        openArchiveModal();
      });
    };

    window.addEventListener(
      WORKTREE_CHAT_OPEN_ARCHIVES_EVENT,
      handleOpenArchives,
    );
    return (): void => {
      window.removeEventListener(
        WORKTREE_CHAT_OPEN_ARCHIVES_EVENT,
        handleOpenArchives,
      );
    };
  }, [scope, primarySurface, loadArchivedChats, openArchiveModal]);

  const archivedViewerSel = scope ?? selectedWorktree;
  const archivedViewerSummary =
    viewerChatId !== null
      ? archivedSummaries.find((summary) => summary.chatId === viewerChatId)
      : undefined;

  // Surface the archive count + modal/viewer-open state to the App Advisor's
  // current-UI-state snapshot (consumed under `chat.archivedChats`). Only the
  // primary instance reports it; secondary scoped instances (plan-explore
  // modal, cowork, popouts) stay out so they cannot clobber the slice.
  useCurrentUiStateReporter(
    'chat.archivedChats',
    (scope && !primarySurface) || !archivedChatsLoaded
      ? null
      : {
          count: archivedSummaries.length,
          modalOpen: archiveModalOpen,
          viewerOpen: Boolean(archivedViewerSummary),
          ...(archivedViewerSummary
            ? {
                viewerChatId: archivedViewerSummary.chatId,
                viewerTitle: getArchivedChatDisplayLabel(archivedViewerSummary),
              }
            : {}),
        },
  );

  const withInFlight = useCallback(
    (
      setIds: (
        updater: (prev: ReadonlySet<string>) => ReadonlySet<string>,
      ) => void,
      chatId: string,
      run: () => Promise<void>,
    ): void => {
      setIds((prev) => new Set(prev).add(chatId));
      void run()
        .catch((error: unknown) => {
          // eslint-disable-next-line no-console
          console.error('Archived chat action failed', error);
        })
        .finally(() => {
          setIds((prev) => {
            const next = new Set(prev);
            next.delete(chatId);
            return next;
          });
        });
    },
    [],
  );

  const dismissArchiveView = useCallback((version: number): void => {
    if (version !== archiveViewVersion.current) return;
    setArchivePopoverOpen(false);
    setArchiveModalOpen(false);
    setViewerChatId(null);
  }, []);

  const handleRestoreArchived = useCallback(
    (chatId: string): void => {
      const state = useChatStore.getState();
      const sel = scope ?? state.selectedWorktree;
      if (!sel) return;
      if (
        sel.projectId === PIPELINE_EDITOR_PROJECT_ID &&
        isChatScopeCommandBlocked(state, sel.projectId, sel.worktreeId)
      )
        return;
      const version = ++archiveViewVersion.current;
      const targetKey = `${sel.projectId}/${sel.worktreeId}`;
      setRestoreFailure((previous) =>
        previous?.chatId === chatId && previous.worktreeKey === targetKey
          ? { ...previous, version }
          : null,
      );
      withInFlight(setRestoringIds, chatId, async () => {
        try {
          await restoreArchivedChat(sel.projectId, sel.worktreeId, chatId);
        } catch (error: unknown) {
          if (version === archiveViewVersion.current) {
            setRestoreFailure({ chatId, worktreeKey: targetKey, version });
          }
          throw error;
        }
        if (version === archiveViewVersion.current) setRestoreFailure(null);
        dismissArchiveView(version);
      });
    },
    [scope, restoreArchivedChat, withInFlight, dismissArchiveView],
  );
  const failedRestoreId =
    restoreFailure?.worktreeKey === worktreeKey &&
    restoreFailure.version === archiveViewVersion.current &&
    archivedSummaries.some(
      (summary) => summary.chatId === restoreFailure.chatId,
    )
      ? restoreFailure.chatId
      : undefined;
  const restoreError = failedRestoreId && (
    <ErrorBanner
      error={`Couldn't restore this ${CHAT_UNIT_LABEL.toLowerCase()}.`}
      errorSource="chat.archive.restore"
      testId="archive-restore-error"
      onRetry={
        restoreDisabled
          ? undefined
          : (): void => handleRestoreArchived(failedRestoreId)
      }
      retrying={restoringIds.has(failedRestoreId)}
    />
  );

  const handleSummarizeArchived = useCallback(
    (chatId: string): void => {
      const sel = scope ?? useChatStore.getState().selectedWorktree;
      if (!sel || sel.projectId === PIPELINE_EDITOR_PROJECT_ID) return;
      const version = ++archiveViewVersion.current;
      withInFlight(setSummarizingIds, chatId, async () => {
        await summarizeArchivedChat(sel.projectId, sel.worktreeId, chatId);
        dismissArchiveView(version);
      });
    },
    [scope, summarizeArchivedChat, withInFlight, dismissArchiveView],
  );

  // Open the read-only transcript viewer for an archived chat. Remember whether
  // the list modal was open so the viewer can return to it on close. Opening the
  // viewer counts as reading the chat, so clear its unread flag.
  const handleOpenArchivedChat = useCallback(
    (chatId: string): void => {
      archiveViewVersion.current += 1;
      setViewerFromModal(archiveModalOpen);
      setArchivePopoverOpen(false);
      setViewerChatId(chatId);
      const sel = scope ?? useChatStore.getState().selectedWorktree;
      if (sel && !readOnlyArchive) {
        void markArchivedChatRead(sel.projectId, sel.worktreeId, chatId);
      }
    },
    [archiveModalOpen, scope, markArchivedChatRead, readOnlyArchive],
  );

  const handleCloseViewer = useCallback((): void => {
    archiveViewVersion.current += 1;
    setViewerChatId(null);
    // When the viewer was launched from the list modal, returning means simply
    // revealing the still-open modal underneath; otherwise nothing else to do.
  }, []);

  // Open the transcript viewer for a specific archived chat in response to the
  // unread-chat toast for an auto-archived chat. The worktree was just selected
  // by the toast handler, so refresh the archive list first, then open.
  useEffect(() => {
    const handleOpenTranscript = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (!isWorktreeChatOpenArchiveTranscriptDetail(detail)) return;
      const sel = scope ?? useChatStore.getState().selectedWorktree;
      if (!sel) return;
      if (detail.projectId !== sel.projectId) return;
      if (detail.worktreeId !== sel.worktreeId) return;

      void loadArchivedChats(sel.projectId, sel.worktreeId).then((): void => {
        const nextSummaries =
          useChatStore.getState().archivedChats[
            `${sel.projectId}/${sel.worktreeId}`
          ] ?? EMPTY_ARCHIVES;
        if (!nextSummaries.some((s) => s.chatId === detail.chatId)) return;
        setArchiveModalOpen(false);
        handleOpenArchivedChat(detail.chatId);
      });
    };

    window.addEventListener(
      WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
      handleOpenTranscript,
    );
    return (): void => {
      window.removeEventListener(
        WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
        handleOpenTranscript,
      );
    };
  }, [scope, loadArchivedChats, handleOpenArchivedChat]);

  // Track unread archive state for the archive icon and menu.
  const hasUnreadArchived = archivedSummaries.some((summary) => summary.unread);

  const closeArchiveMenu = useCallback((): void => setArchiveMenu(null), []);

  const handleMarkAllArchivedRead = useCallback((): void => {
    setArchiveMenu(null);
    const sel = scope ?? useChatStore.getState().selectedWorktree;
    if (!sel || readOnlyArchive) return;
    void markAllArchivedChatsRead(sel.projectId, sel.worktreeId);
  }, [scope, markAllArchivedChatsRead, readOnlyArchive]);

  const openMenu: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (readOnlyArchive) return;
    event.preventDefault();
    setArchivePopoverOpen(false);
    setArchiveMenu({ x: event.clientX, y: event.clientY });
  };
  const trigger =
    archivedSummaries.length === 0 ? null : (
      <div
        className={`relative shrink-0 ${className}`.trimEnd()}
        onPointerLeave={
          inCard ? undefined : (): void => setArchivePopoverOpen(false)
        }
      >
        {inCard ? (
          <ActivityActionRow
            icon={<ArchiveIcon />}
            testId="chat-tab-archive"
            label={`Archived ${CHAT_UNIT_LABEL}s`}
            onClick={openArchiveModal}
            buttonProps={{
              'aria-haspopup': 'dialog',
              onContextMenu: openMenu,
            }}
          >
            {hasUnreadArchived && (
              <Dot tone="unread" label="Unread archived chats" />
            )}
            <ActivityCardState>
              <span data-testid="chat-tab-archive-count">
                {archivedSummaries.length}
              </span>
            </ActivityCardState>
          </ActivityActionRow>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              iconShape="nested"
              ink={hasUnreadArchived ? 'warning' : 'default'}
              // Beside the tab strip's other controls, so the hit area stays its own.
              touchArea="contained"
              className="electron-no-drag"
              data-testid="chat-tab-archive"
              data-unread={hasUnreadArchived ? 'true' : undefined}
              onPointerEnter={() => {
                archiveViewVersion.current += 1;
                setArchivePopoverOpen(true);
              }}
              onClick={openArchiveModal}
              onContextMenu={openMenu}
              aria-label={`Archived ${CHAT_UNIT_LABEL}s (${archivedSummaries.length})`}
              aria-haspopup="dialog"
            >
              <ArchiveIcon size={16} />
              <Count
                value={archivedSummaries.length}
                placement="icon"
                data-testid="chat-tab-archive-count"
                className="pointer-events-none absolute -right-1 -top-1"
              />
            </Button>
            {archivePopoverOpen && (
              <ArchivedChatsPopover
                summaries={archivedSummaries}
                onOpenChat={handleOpenArchivedChat}
                onRestore={handleRestoreArchived}
                restoreDisabled={restoreDisabled}
                restoreError={restoreError}
                onSummarize={canSummarize ? handleSummarizeArchived : undefined}
                onOpenModal={openArchiveModal}
                summarizingIds={summarizingIds}
                restoringIds={restoringIds}
                align={popoverAlign}
              />
            )}
          </>
        )}
      </div>
    );
  return (
    <>
      {children ? (
        <ArchiveActionContext.Provider value={trigger}>
          {children}
        </ArchiveActionContext.Provider>
      ) : (
        trigger
      )}
      {trigger && archiveMenu && (
        <TabContextMenu
          x={archiveMenu.x}
          y={archiveMenu.y}
          dataTestId="chat-tab-archive-menu"
          onClose={closeArchiveMenu}
          items={[
            {
              key: 'mark-all-read',
              label: 'Mark all as read',
              icon: <CheckIcon />,
              disabled: !hasUnreadArchived,
              testId: 'chat-tab-archive-mark-all-read',
              onSelect: handleMarkAllArchivedRead,
            },
          ]}
        />
      )}
      {trigger && archiveModalOpen && (
        <Suspense fallback={null}>
          <ArchivedChatsModal
            summaries={archivedSummaries}
            onOpenChat={handleOpenArchivedChat}
            onRestore={handleRestoreArchived}
            restoreDisabled={restoreDisabled}
            restoreError={restoreError}
            onSummarize={canSummarize ? handleSummarizeArchived : undefined}
            onClose={() => setArchiveModalOpen(false)}
            onMarkAllRead={handleMarkAllArchivedRead}
            summarizingIds={summarizingIds}
            restoringIds={restoringIds}
          />
        </Suspense>
      )}
      {viewerChatId !== null && archivedViewerSel && archivedViewerSummary && (
        <Suspense fallback={null}>
          <ArchivedChatTranscriptModal
            projectId={archivedViewerSel.projectId}
            worktreeId={archivedViewerSel.worktreeId}
            summary={archivedViewerSummary}
            onRestore={() => handleRestoreArchived(viewerChatId)}
            restoreDisabled={restoreDisabled}
            restoreError={
              viewerChatId === failedRestoreId ? restoreError : undefined
            }
            onSummarize={
              canSummarize
                ? () => handleSummarizeArchived(viewerChatId)
                : undefined
            }
            restoring={restoringIds.has(viewerChatId)}
            summarizing={summarizingIds.has(viewerChatId)}
            onClose={handleCloseViewer}
            noEnterAnimation={viewerFromModal}
          />
        </Suspense>
      )}
    </>
  );
});
