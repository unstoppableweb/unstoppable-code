/**
 * WorktreePart — the worktree content region of WorktreeManager, backed by
 * the VS Code-style panel grid (Phase 3 cutover). Replaces the old fixed
 * ChatPanel + ActivityPanel + splitter stack: the default layout reproduces
 * that arrangement (chat center, terminal below, activity right) and every
 * further arrangement is a user-driven grid operation.
 *
 * The grid machinery itself lives in `PanelGridSurface` (shared with the
 * Cowork page); this component owns the worktree-specific chrome around it —
 * the top bar, the Home empty state, and the auxiliary (popped-out) window
 * hosts. WorktreePart stays mounted while MainPage is hidden, so it is the
 * single owner of aux windows (and their panel content portals) for ALL
 * worktree keys.
 *
 * Layout lifetime: layouts are keyed per worktree and are intentionally NOT
 * disposed on unmount or worktree switch — switching back restores the exact
 * arrangement. `disposeLayout` runs from WorktreeManager's archive path when
 * a worktree is deleted.
 */
import { ComposerNoticeStack, Surface } from '@canopy/ui-shared/components';
import { lazy, Suspense, useMemo, type JSX } from 'react';
import {
  localPlatform,
  needsPageTitlebarDragRegion,
} from '@/lib/local-platform';
import type { PanelHostState } from '@/lib/panels/panel-host-context';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { WorktreeActivityProvider, WorkingFolder } from '@canopy/ui-app';
import { PrStatusBar } from '@/components/github/PrStatusBar';
import { WorktreeLaunchButton } from '@/components/activity/WorktreeLaunchButton';
import { OpenDropdown } from '../worktree/OpenDropdown';
import {
  WorkspaceLayoutControls,
  TerminalActivityAction,
} from './WorkspaceLayoutControls';
import { openContentPanel } from '@/lib/panels/chat-panel-sync';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';
import { useActiveWorktreeCwd } from '@/hooks/useActiveWorktreeCwd';
import {
  ArchivedChatsControl,
  ArchivedChatsAction,
} from '@/components/chat/ArchivedChatsControl';
import { DesktopLiveShareButton } from '@/live-share/DesktopLiveShareButton';
import { AuxPanelWindow } from '@/components/panels/AuxPanelWindow';
import { PanelContentRoot } from '@/components/panels/PanelContentRoot';
import { PanelGridSurface } from '@/components/panels/PanelGridSurface';
import { WorktreeGitActionError } from '@/components/github/WorktreeGitActionError';
import { useWorktreeScriptActions } from '@/components/panels/useWorktreeScriptActions';
import { PairedWorktreeTopBar } from '@/paired-computers/PairedWorktreeTopBar';
import { ChatStateNotices } from '@/components/chat/ChatStateNotices';
import { useChatStore } from '@/stores/chatStore';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

function ActiveFolder(): JSX.Element | null {
  const path = useActiveWorktreeCwd();
  return path ? <WorkingFolder path={path} /> : null;
}

const HomeSurface = lazy(async () => {
  const mod = await import('@/components/home/HomeSurface');
  return { default: mod.HomeSurface };
});

export interface WorktreePartProps {
  /** Selected worktree, or nulls for the no-selection empty state. */
  projectId: string | null;
  worktreeId: string | null;
  viewModeReady: boolean;
  /** Whether the page-level worktree surface is actually on screen. */
  visible?: boolean;
  /**
   * Whether the page this part belongs to is the one showing. The part stays
   * mounted under other pages; its Home empty state mounts only while its
   * own page shows. Unlike `visible`, an overlay over the page (Settings, an
   * archive view) leaves this on, so the draft composer under it stays put.
   */
  pageShown?: boolean;
  /**
   * Off while the project's More page, or an archived worktree, covers the
   * worktree. That page is one card under the window's empty top bar row,
   * like every page without a top bar, so the worktree's bar and the notices
   * under it do not render.
   */
  topBarShown?: boolean;
  /** Opens the workspace settings modal (threaded to the activity panel). */
  onOpenSettingsTab?: (tab: 'scripts' | 'hooks') => void;
}

/**
 * Until a paired task's chats load there is no chat panel to say why: a
 * first read that failed, or a computer that is offline or out of Remote
 * Control, shows here with its Retry (CAN-8042). Once chats load, their
 * panel shows the same notices.
 */
function PairedChatLoadNotice({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): JSX.Element | null {
  const hasChats = useChatStore(
    (state) =>
      (state.worktreeChats[`${projectId}/${worktreeId}`]?.tabs.length ?? 0) > 0,
  );
  return hasChats ? null : (
    <div className="px-3">
      <ComposerNoticeStack data-testid="paired-task-state-notices">
        <ChatStateNotices projectId={projectId} worktreeId={worktreeId} />
      </ComposerNoticeStack>
    </div>
  );
}

export function WorktreePart({
  projectId,
  worktreeId,
  viewModeReady,
  visible = true,
  pageShown = true,
  topBarShown = true,
  onOpenSettingsTab,
}: WorktreePartProps): JSX.Element {
  // A paired computer's task (CAN-8042) shows only its chat grid: the
  // local chrome reads this computer's checkout, scripts and PRs.
  const paired = projectId !== null && isPairedComputerId(projectId);
  // Its grid waits for this account's read of its chats: until then the
  // stored layout holds only titles an earlier account may have seen.
  const pairedChatsLoaded = useChatStore(
    (state) =>
      paired && state.worktreeChats[`${projectId}/${worktreeId}`] !== undefined,
  );
  // The one script-shortcut dispatcher and pin source for the selected
  // worktree, live only while this part is on screen.
  const pinnedActions = useWorktreeScriptActions({
    projectId: paired ? null : projectId,
    worktreeId: paired ? null : worktreeId,
    active: visible && !paired,
  });
  const hostState = useMemo<PanelHostState>(
    () => ({ viewModeReady, visible, onOpenSettingsTab }),
    [viewModeReady, visible, onOpenSettingsTab],
  );

  // Auxiliary (pulled-out) window hosts — one per open aux record, across
  // ALL worktrees (WorktreePart stays mounted while MainPage is hidden, so
  // pulled-out windows survive page navigation and worktree switches). Each
  // host portals its grid into its own child window; nothing renders in the
  // main window's DOM.
  const auxWindows = usePanelWindowsStore((s) => s.auxWindows);
  const auxWindowHosts = Object.values(auxWindows).map((record) => (
    <AuxPanelWindow
      key={record.auxWindowId}
      record={record}
      hostState={hostState}
    />
  ));

  if (projectId === null || worktreeId === null) {
    // No worktree selected and no pending Home send: render the Home surface
    // (embedded) in place of the old static "select a worktree" message card,
    // so this region stays a live draft composer instead of a dead end.
    // HomeSurface owns its own background tint + gradient treatment, so this
    // shell stays plain (no bg-card/50 — that would double up with
    // HomeSurface's own tint). The null-key PanelContentRoot keeps aux-window
    // content mounted while nothing is selected.
    return (
      <section
        data-testid="worktree-part"
        className="relative flex min-h-55 min-w-0 flex-1 flex-col overflow-hidden"
      >
        {needsPageTitlebarDragRegion(localPlatform()) && (
          <div className="electron-drag absolute inset-x-0 top-0 h-10" />
        )}
        {/* Selecting a Cowork entry clears the worktree selection while
            another page shows. Mounting Home here then, unseen, rendered a
            whole composer on every such switch and re-rendered it as its
            data arrived. Its draft lives in the Home composer store, so it
            is the same draft when this page shows again. */}
        {pageShown && (
          <Suspense fallback={null}>
            <HomeSurface variant="embedded" />
          </Suspense>
        )}
        <PanelContentRoot worktreeKey={null} hostState={hostState} />
        {auxWindowHosts}
      </section>
    );
  }

  if (paired) {
    return (
      <Surface
        data-testid="worktree-part"
        data-paired-computer-task=""
        as="section"
        variant="workspace-panel"
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        {/* One child, as the local branch's chrome is, so the grid and the
            aux window hosts keep their child positions: a switch between a
            local and a paired task never remounts them, which would close
            every pop-out window. */}
        <>
          <PairedWorktreeTopBar projectId={projectId} worktreeId={worktreeId} />
          <PairedChatLoadNotice projectId={projectId} worktreeId={worktreeId} />
        </>
        {pairedChatsLoaded ? (
          <PanelGridSurface
            projectId={projectId}
            worktreeId={worktreeId}
            hostState={hostState}
          />
        ) : null}
        {auxWindowHosts}
      </Surface>
    );
  }

  return (
    <Surface
      data-worktree-grid={topBarShown ? '' : undefined}
      data-testid="worktree-part"
      as="section"
      variant="workspace-panel"
      className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
    >
      {topBarShown && (
        <WorktreeGitActionError projectId={projectId} worktreeId={worktreeId} />
      )}
      <ArchivedChatsControl scope={{ projectId, worktreeId }} primarySurface>
        <PrStatusBar
          projectId={projectId}
          worktreeId={worktreeId}
          viewModeReady={viewModeReady}
          renderWorkspace={({ gitActions, ...environment }) => (
            <WorktreeActivityProvider
              worktreeId={worktreeId}
              {...environment}
              location="Local"
              onViewChanges={() => {
                void openContentPanel(
                  makeWorktreePanelKey(projectId, worktreeId),
                  {
                    kind: 'activity-card',
                    panelId: 'panel-activity-card-changed-files',
                    title: 'Changes',
                    instance: { sectionId: 'changed-files' },
                  },
                );
              }}
              folder={<ActiveFolder />}
              pins={pinnedActions}
              actions={
                <>
                  {gitActions}
                  <OpenDropdown
                    card
                    projectId={projectId}
                    worktreeId={worktreeId}
                  />
                  <TerminalActivityAction
                    projectId={projectId}
                    worktreeId={worktreeId}
                  />
                  <WorktreeLaunchButton
                    projectId={projectId}
                    worktreeId={worktreeId}
                    card
                  />
                  <DesktopLiveShareButton
                    projectId={projectId}
                    worktreeId={worktreeId}
                  />
                  <ArchivedChatsAction />
                </>
              }
            >
              <WorkspaceLayoutControls
                projectId={projectId}
                worktreeId={worktreeId}
              >
                <PanelGridSurface
                  projectId={projectId}
                  worktreeId={worktreeId}
                  hostState={hostState}
                />
              </WorkspaceLayoutControls>
            </WorktreeActivityProvider>
          )}
        />
      </ArchivedChatsControl>
      {auxWindowHosts}
    </Surface>
  );
}
