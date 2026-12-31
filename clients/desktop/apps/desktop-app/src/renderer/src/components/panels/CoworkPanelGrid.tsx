import { memo, useState, type JSX } from 'react';
import { WorktreeActivityProvider } from '@canopy/ui-app';
import {
  ActivityCardItem,
  ActivityCardShowMore,
} from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { OpenDropdown } from '@/components/worktree/OpenDropdown';
import {
  ArchivedChatsControl,
  ArchivedChatsAction,
} from '@/components/chat/ArchivedChatsControl';
import { ProjectIcon } from '@/components/shared/ProjectIcon';
import { ChatProjectSettingsModal } from '@/components/standalone-chat/ChatProjectSettingsModal';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import type { CoworkWorkspaceIdentity } from '@/lib/cowork-workspace-identity';
import { isWebCoreScope } from '@/lib/chat-authority';
import { DesktopLiveShareButton } from '@/live-share/DesktopLiveShareButton';
import { liveShareProjectEligible } from '@/live-share/live-share-dialog-store';
import {
  PanelGridSurface,
  type PanelGridSurfaceProps,
} from './PanelGridSurface';
import {
  WorkspaceLayoutControls,
  TerminalActivityAction,
} from './WorkspaceLayoutControls';

export const CoworkPanelGrid = memo(function CoworkPanelGrid({
  identity,
  loadError,
  ...grid
}: PanelGridSurfaceProps & {
  identity: CoworkWorkspaceIdentity | null;
  loadError?: JSX.Element | null;
}): JSX.Element {
  const { projectId, worktreeId } = grid;
  const scope = { projectId, worktreeId };
  const workspace = useProjectsStore((s) =>
    s.projects.find((project) => project.id === projectId),
  );
  const chatProject = useStandaloneChatStore(
    (s) => s.chatProjects.find((p) => p.id === projectId) ?? null,
  );
  const updateChatProject = useStandaloneChatStore((s) => s.updateChatProject);
  const deleteChatProject = useStandaloneChatStore((s) => s.deleteChatProject);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { nativeWorktreeOpen, chatArchives, terminalPty } =
    useScopeCapabilities(scope);
  const canShare =
    workspace?.type === 'cowork' && liveShareProjectEligible(projectId);
  const content = (
    <WorktreeActivityProvider
      worktreeId={worktreeId}
      location={isWebCoreScope(projectId) ? 'Cloud' : 'Local'}
      branch=""
      folder={
        identity && (
          <ActivityCardItem
            icon={
              <ProjectIcon
                workspaceId={projectId}
                kind="cowork"
                color={identity.color}
              />
            }
            label={
              <span
                data-testid="cowork-workspace-name"
                className={POSTHOG_REPLAY_MASK_CLASS}
              >
                {identity.name}
              </span>
            }
          />
        )
      }
      projectSettings={
        chatProject && (
          <ActivityCardShowMore
            testId="cowork-project-settings"
            onClick={() => setSettingsOpen(true)}
          >
            Project settings
          </ActivityCardShowMore>
        )
      }
      actions={
        nativeWorktreeOpen || terminalPty || chatArchives || canShare ? (
          <>
            {nativeWorktreeOpen && <OpenDropdown {...scope} card />}
            <TerminalActivityAction {...scope} />
            {canShare && <DesktopLiveShareButton {...scope} />}
            {chatArchives && <ArchivedChatsAction />}
          </>
        ) : undefined
      }
    >
      {loadError ?? (
        <WorkspaceLayoutControls {...scope}>
          <PanelGridSurface {...grid} />
        </WorkspaceLayoutControls>
      )}
    </WorktreeActivityProvider>
  );

  return (
    <>
      {chatArchives ? (
        <ArchivedChatsControl scope={scope} primarySurface>
          {content}
        </ArchivedChatsControl>
      ) : (
        content
      )}
      {settingsOpen && (
        <ChatProjectSettingsModal
          isOpen
          project={chatProject}
          externalPath={
            workspace?.type === 'cowork' ? workspace.externalPath : undefined
          }
          onClose={() => setSettingsOpen(false)}
          onSave={updateChatProject}
          onDelete={deleteChatProject}
        />
      )}
    </>
  );
});
