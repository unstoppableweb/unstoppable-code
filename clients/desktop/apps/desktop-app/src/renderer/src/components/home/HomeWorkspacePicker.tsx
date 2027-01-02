import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import { isDefaultCoworkWorkspaceId } from '@canopy/desktop-shared/types';
import { useProjectsStore } from '@/stores/projectsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import {
  isComposerHomeScope,
  OPEN_WORKSPACE_PICKER_EVENT,
} from '@/lib/composerShortcutRequests';
import { WorkspaceDropdown } from '../shared/WorkspaceDropdown';
import {
  getHomeScope,
  shouldShowHomeWorkspacePicker,
  useHomeScope,
} from './homeScope';
import {
  homeSendTargetSessionKey,
  waitForHomeDefaultChats,
} from './homeSendTarget';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { useHomeLinkProjectPreview } from './homeLinkProjectPreview';
import { useHomeBotTarget } from './homeBotTarget';

interface HomeWorkspacePickerProps {
  commandOpenSignal?: number;
  shortcutEnabled: boolean;
  onRestoreFocus?: () => void;
  seedFallbackActive?: boolean;
}

export function HomeWorkspacePicker({
  commandOpenSignal = 0,
  shortcutEnabled,
  onRestoreFocus,
  seedFallbackActive = false,
}: HomeWorkspacePickerProps): JSX.Element | null {
  const allProjects = useProjectsStore((s) => s.projects);
  const scope = useHomeScope();
  const contextHydrated = useWorkspaceContextStore((state) => state.hydrated);
  const orgProjectsEnabled = useCanopyOrgProjectsEnabled();
  const contextReady = !orgProjectsEnabled || contextHydrated;
  const { projects, defaultCoworkId } = scope;
  const { workspaceId, mode, selectWorkspace } = useHomeComposerStore(
    useShallow((s) => ({
      workspaceId: s.workspaceId,
      mode: s.mode,
      selectWorkspace: s.selectWorkspace,
    })),
  );
  const linkPreview = useHomeLinkProjectPreview();
  const bot = useHomeBotTarget();
  const openAddWorkspaceModal = useNavigationStore(
    (s) => s.openAddWorkspaceModal,
  );
  const unlistedWorkspaceIds = useMemo(
    (): readonly string[] =>
      allProjects
        .filter((project) => isDefaultCoworkWorkspaceId(project.id))
        .map((project) => project.id),
    [allProjects],
  );

  const sortedWorkspaces = useMemo(
    () => [...projects].sort((a, b) => a.order - b.order),
    [projects],
  );

  const [noProjectPending, setNoProjectPending] = useState(false);
  const noProjectRequest = useRef(0);
  const noProjectInProgress = useRef(false);
  const session = homeSendTargetSessionKey();
  useEffect(() => {
    noProjectInProgress.current = false;
    setNoProjectPending(false);
    return (): void => {
      noProjectRequest.current += 1;
      noProjectInProgress.current = false;
    };
  }, [session]);

  const [openSignal, setOpenSignal] = useState(0);
  useEffect(() => {
    if (!shortcutEnabled) {
      return undefined;
    }

    function handleOpenRequest(event: Event): void {
      const detail: unknown =
        event instanceof CustomEvent ? event.detail : null;
      if (mode !== 'chat' || !isComposerHomeScope(detail)) {
        return;
      }
      event.preventDefault();
      setOpenSignal((signal) => signal + 1);
    }

    document.addEventListener(OPEN_WORKSPACE_PICKER_EVENT, handleOpenRequest);
    return (): void => {
      document.removeEventListener(
        OPEN_WORKSPACE_PICKER_EVENT,
        handleOpenRequest,
      );
    };
  }, [mode, shortcutEnabled]);

  if (
    !shouldShowHomeWorkspacePicker(scope, workspaceId, seedFallbackActive) &&
    !linkPreview &&
    bot.target === null
  ) {
    return null;
  }

  function selectHomeWorkspace(id: string): void {
    const current = useHomeComposerStore.getState();
    const target = current.linkTarget;
    if (
      current.workspaceId === id &&
      (target.status === 'idle' || target.status === 'inactive')
    ) {
      current.setBotTargetChoice('project');
      return;
    }
    if (
      target.status !== 'idle' &&
      target.status !== 'inactive' &&
      current.workspaceId !== id &&
      current.fileReferences.some(
        (reference) =>
          reference.kind === undefined ||
          reference.kind === 'file' ||
          reference.kind === 'folder' ||
          reference.kind === 'prompt',
      )
    ) {
      current.setSendError(
        current.fileReferences.some((reference) => reference.kind === 'prompt')
          ? 'Remove the saved prompt mentions before switching projects, or dismiss the link.'
          : 'Remove the file mentions before switching projects, or dismiss the link.',
      );
      return;
    }
    selectWorkspace(id, {
      explicit: true,
      ...(target.status !== 'idle' && target.status !== 'inactive'
        ? { preserveDraft: true }
        : {}),
    });
  }

  function chooseNoProject(): void {
    if (noProjectInProgress.current || !contextReady) return;
    const chatsId = defaultCoworkId;
    noProjectInProgress.current = true;
    const request = ++noProjectRequest.current;
    const selectionAtStart =
      useHomeComposerStore.getState().workspaceSelectionGeneration;
    setNoProjectPending(true);
    void waitForHomeDefaultChats(chatsId).then((outcome) => {
      if (request !== noProjectRequest.current) return;
      noProjectInProgress.current = false;
      setNoProjectPending(false);
      if (
        homeSendTargetSessionKey() !== session ||
        getHomeScope().defaultCoworkId !== chatsId ||
        useHomeComposerStore.getState().workspaceSelectionGeneration !==
          selectionAtStart
      ) {
        return;
      }
      if (outcome.status === 'ready') {
        selectHomeWorkspace(chatsId);
        return;
      }
      useHomeComposerStore
        .getState()
        .setSendError('Couldn’t set up Chats. Try again.');
    });
  }

  const noProjectOffered =
    workspaceId === null || workspaceId === defaultCoworkId || bot.selected;

  return (
    <div data-testid="home-workspace-picker">
      <WorkspaceDropdown
        workspaces={sortedWorkspaces}
        cloudWorkspaces={scope.cloudProjects}
        unlistedWorkspaceIds={unlistedWorkspaceIds}
        selectedWorkspaceId={
          linkPreview?.kind === 'existing-project'
            ? linkPreview.workspaceId
            : linkPreview?.kind === 'create-project' || workspaceId === null
              ? ''
              : workspaceId
        }
        allowUnset
        pendingWorkspace={
          linkPreview?.kind === 'create-project'
            ? { title: `New project for ${linkPreview.repositoryLabel}` }
            : undefined
        }
        placeholder="Choose project"
        onSelect={selectHomeWorkspace}
        {...(noProjectOffered
          ? {
              noProjectOption: {
                label: 'Chat without a project',
                selected: workspaceId === defaultCoworkId && !linkPreview,
                pending: noProjectPending || !contextReady,
                onSelect: chooseNoProject,
              },
            }
          : {})}
        onClear={
          workspaceId === defaultCoworkId || linkPreview
            ? undefined
            : chooseNoProject
        }
        {...(bot.target === null
          ? {}
          : {
              botOption: {
                target: bot.target,
                selected: bot.selected,
                onSelect: (): void => {
                  noProjectRequest.current += 1;
                  noProjectInProgress.current = false;
                  setNoProjectPending(false);
                  useHomeComposerStore.getState().setBotTargetChoice('bot');
                },
              },
            })}
        onAddWorkspace={openAddWorkspaceModal}
        testIdPrefix="home-workspace"
        capsule
        openSignal={openSignal + commandOpenSignal}
        onRestoreFocus={onRestoreFocus}
      />
    </div>
  );
}
