import { useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import type {
  SidebarItem,
  SidebarItemsLoadWarning,
} from '@canopy/desktop-shared/types';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import {
  homeBranchTargetsEqual,
  NEW_WORKTREE_TARGET,
  useHomeComposerStore,
  type HomeComposerState,
  type HomeSeedFallbackRecord,
} from '@/stores/homeComposerStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import type { HomeScope } from './homeScope';
import { isHomeSendTargetUsable } from './homeSendTarget';

export interface HomeSeedFallbackNotice {
  readonly unavailableWorkspaceId: string;
  readonly failedName: string;
  readonly failedCode: SidebarItemsLoadWarning['code'];
  readonly failedFileName: string | null;
  readonly targetName: string;
}

export interface HomeSeedFallbackNoticeInput {
  readonly record: HomeSeedFallbackRecord | null;
  readonly workspaceId: string | null;
  readonly targetUsable: boolean;
  readonly projectLoadWarnings: readonly SidebarItemsLoadWarning[];
  readonly projects: readonly SidebarItem[];
}

function lastPathSegment(filePath: string): string | null {
  const segments = filePath.split(/[/\\]/);
  const last = segments[segments.length - 1];
  return last === undefined || last.trim() === '' ? null : last;
}

export function resolveHomeSeedFallbackNotice(
  input: HomeSeedFallbackNoticeInput,
): HomeSeedFallbackNotice | null {
  const { record } = input;
  if (record === null) return null;
  if (!input.targetUsable || input.workspaceId !== record.seededWorkspaceId)
    return null;
  const warning = input.projectLoadWarnings.find(
    (each) => each.workspaceId === record.unavailableWorkspaceId,
  );
  if (warning === undefined) return null;
  const failedName = warning.workspaceName.trim();
  if (failedName === '') return null;
  const project = input.projects.find(
    (each) => each.id === record.seededWorkspaceId,
  );
  if (project === undefined) return null;
  return {
    unavailableWorkspaceId: record.unavailableWorkspaceId,
    failedName,
    failedCode: warning.code,
    failedFileName:
      warning.code === 'invalid-canopy-json'
        ? lastPathSegment(warning.filePath)
        : null,
    targetName: getWorkspaceDisplayName(project),
  };
}

export function useHomeSeedFallback(
  targetUsable: boolean,
): HomeSeedFallbackNotice | null {
  const { record, workspaceId } = useHomeComposerStore(
    useShallow((state) => ({
      record: state.seedFallback,
      workspaceId: state.workspaceId,
    })),
  );
  const { projectLoadWarnings, projects } = useProjectsStore(
    useShallow((state) => ({
      projectLoadWarnings: state.projectLoadWarnings,
      projects: state.projects,
    })),
  );
  return useMemo(
    () =>
      resolveHomeSeedFallbackNotice({
        record,
        workspaceId,
        targetUsable,
        projectLoadWarnings,
        projects,
      }),
    [record, workspaceId, targetUsable, projectLoadWarnings, projects],
  );
}

export function resolveHomeSeedWorkspace(
  scope: Pick<HomeScope, 'projects'>,
  preferredId: string | null,
  isUsable: (workspaceId: string) => boolean,
): string | null {
  if (
    preferredId !== null &&
    scope.projects.some((project) => project.id === preferredId) &&
    isUsable(preferredId)
  ) {
    return preferredId;
  }
  return scope.projects.find((project) => isUsable(project.id))?.id ?? null;
}

let dismissals: { epoch: number; ids: Set<string> } = {
  epoch: -1,
  ids: new Set<string>(),
};

function currentDismissals(): Set<string> {
  const epoch = useWorkspaceContextStore.getState().accountEpoch;
  if (dismissals.epoch !== epoch) dismissals = { epoch, ids: new Set() };
  return dismissals.ids;
}

export function dismissHomeSeedFallback(unavailableWorkspaceId: string): void {
  currentDismissals().add(unavailableWorkspaceId);
  useHomeComposerStore.getState().setSeedFallback(null);
}

export function isHomeSeedFallbackDismissed(
  unavailableWorkspaceId: string,
): boolean {
  return currentDismissals().has(unavailableWorkspaceId);
}

export function canHomeFollowRecoveredProject(
  state: Pick<
    HomeComposerState,
    | 'text'
    | 'isSending'
    | 'attachments'
    | 'pendingAttachmentImportIds'
    | 'scheduledSendDraft'
    | 'selectedWorkflow'
    | 'branchTarget'
    | 'selectedRepoId'
    | 'fileReferences'
  >,
): boolean {
  return (
    state.text.trim() === '' &&
    !state.isSending &&
    state.attachments.length === 0 &&
    state.pendingAttachmentImportIds.length === 0 &&
    state.scheduledSendDraft === null &&
    state.selectedWorkflow === null &&
    homeBranchTargetsEqual(state.branchTarget, NEW_WORKTREE_TARGET) &&
    state.selectedRepoId === undefined &&
    !state.fileReferences.some(
      (reference) =>
        reference.kind === undefined ||
        reference.kind === 'file' ||
        reference.kind === 'folder' ||
        reference.kind === 'prompt',
    )
  );
}

export function settleHomeSeedFallback(): void {
  const composer = useHomeComposerStore.getState();
  const record = composer.seedFallback;
  if (record === null) return;
  if (composer.workspaceId !== record.seededWorkspaceId) {
    composer.setSeedFallback(null);
    return;
  }
  const projects = useProjectsStore.getState();
  if (projects.projectInventoryStatus === 'loading') return;
  if (projects.failedWorkspaceIds.has(record.unavailableWorkspaceId)) return;
  if (
    isHomeSendTargetUsable(record.unavailableWorkspaceId) &&
    canHomeFollowRecoveredProject(composer)
  ) {
    composer.selectWorkspace(record.unavailableWorkspaceId, {
      preserveDraft: true,
      keepBotTarget: true,
    });
    return;
  }
  composer.setSeedFallback(null);
}

export function useHomeSeedFallbackRecovery(): void {
  const record = useHomeComposerStore((state) => state.seedFallback);
  const { failedWorkspaceIds, projects, projectInventoryStatus } =
    useProjectsStore(
      useShallow((state) => ({
        failedWorkspaceIds: state.failedWorkspaceIds,
        projects: state.projects,
        projectInventoryStatus: state.projectInventoryStatus,
      })),
    );
  useEffect(() => {
    settleHomeSeedFallback();
  }, [record, failedWorkspaceIds, projects, projectInventoryStatus]);
}
