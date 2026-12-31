import { Surface } from '@canopy/ui-shared/components';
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
import { useWorktreeScriptActions } from '@/components/panels/useWorktreeScriptActions';
import { PairedWorktreePanelGrid } from '@/paired-computers/PairedWorktreePanelGrid';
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
  projectId: string | null;
  worktreeId: string | null;
  viewModeReady: boolean;
  visible?: boolean;
  pageShown?: boolean;
  topBarShown?: boolean;
  onOpenSettingsTab?: (tab: 'scripts' | 'hooks') => void;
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
  const paired = projectId !== null && isPairedComputerId(projectId);
  const pairedChatState = useChatStore((state) => {
    const chats = paired
      ? state.worktreeChats[`${projectId}/${worktreeId}`]
      : undefined;
    if (!chats) return 'loading';
    return chats.tabs.length > 0 ? 'ready' : 'empty';
  });
  const pinnedActions = useWorktreeScriptActions({
    projectId: paired ? null : projectId,
    worktreeId: paired ? null : worktreeId,
    active: visible && !paired,
  });
  const hostState = useMemo<PanelHostState>(
    () => ({ viewModeReady, visible, onOpenSettingsTab }),
    [viewModeReady, visible, onOpenSettingsTab],
  );

  const auxWindows = usePanelWindowsStore((s) => s.auxWindows);
  const auxWindowHosts = Object.values(auxWindows).map((record) => (
    <AuxPanelWindow
      key={record.auxWindowId}
      record={record}
      hostState={hostState}
    />
  ));

  if (projectId === null || worktreeId === null) {
    return (
      <section
        data-testid="worktree-part"
        className="relative flex min-h-55 min-w-0 flex-1 flex-col overflow-hidden"
      >
        {needsPageTitlebarDragRegion(localPlatform()) && (
          <div className="electron-drag absolute inset-x-0 top-0 h-10" />
        )}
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
        data-worktree-grid={
          topBarShown && pairedChatState !== 'loading' ? '' : undefined
        }
        as="section"
        variant="workspace-panel"
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        <PairedWorktreePanelGrid
          projectId={projectId}
          worktreeId={worktreeId}
          hostState={hostState}
          chatState={pairedChatState}
        />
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
