import { type SidebarItem } from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { orgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import {
  linkedPersonalWorkspaceIdsForContext,
  useLinkedPersonalWorkspacesStore,
} from '@/stores/linkedPersonalWorkspacesStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  isWorkspaceInContext,
  workspaceOwnerContext,
} from './automationContextScope';

type ScopedWorkspace = Pick<SidebarItem, 'id' | 'owner'>;

export function scopeWorkspacesToContext<T extends ScopedWorkspace>(
  workspaces: readonly T[],
  context: WorkspaceContext | undefined,
  linkedPersonalIds: readonly string[],
): T[] {
  if (context === undefined) return [...workspaces];
  const linked = new Set(linkedPersonalIds);
  return workspaces.filter((workspace) =>
    isWorkspaceInContext(workspace, context, linked),
  );
}

export function isWorkspaceIdInContext(
  workspaceId: string,
  workspaces: readonly ScopedWorkspace[],
  context: WorkspaceContext | undefined,
  linkedPersonalIds: readonly string[],
): boolean {
  if (context === undefined) return true;
  const workspace = workspaces.find((item) => item.id === workspaceId);
  if (workspace === undefined)
    return (
      isBotProjectId(workspaceId) ||
      (context.kind === 'organization' &&
        workspaceId === orgDefaultCoworkWorkspaceId(context.organizationId))
    );
  return isWorkspaceInContext(workspace, context, new Set(linkedPersonalIds));
}

export function isWorkspaceIdInScopingContext(workspaceId: string): boolean {
  const context = getSidebarScopingContext();
  return isWorkspaceIdInContext(
    workspaceId,
    useProjectsStore.getState().projects,
    context,
    linkedPersonalWorkspaceIdsForContext(
      useLinkedPersonalWorkspacesStore.getState(),
      context,
    ),
  );
}

export function isChatTabInScopingContext(
  workspaceId: string,
  executionContext: string | undefined,
  hasConversationContent: boolean,
): boolean {
  const context = getSidebarScopingContext();
  if (context === undefined) return true;
  const workspace = useProjectsStore
    .getState()
    .projects.find((item) => item.id === workspaceId);
  if (workspace === undefined) return isBotProjectId(workspaceId);
  if (workspace.owner?.type === 'organization') {
    return (
      context.kind === 'organization' &&
      context.organizationId === workspace.owner.organizationId
    );
  }
  if (executionContext !== undefined) {
    const captured = parseWorkspaceContext(executionContext);
    return captured !== null && isSameWorkspaceContext(captured, context);
  }
  if (hasConversationContent) return context.kind === 'personal';
  return isWorkspaceIdInContext(
    workspaceId,
    useProjectsStore.getState().projects,
    context,
    linkedPersonalWorkspaceIdsForContext(
      useLinkedPersonalWorkspacesStore.getState(),
      context,
    ),
  );
}

export async function switchContextForWorkspace(
  workspaceId: string,
): Promise<boolean> {
  if (isWorkspaceIdInScopingContext(workspaceId)) return true;
  const workspace = useProjectsStore
    .getState()
    .projects.find((item) => item.id === workspaceId);
  if (workspace === undefined) return false;
  try {
    await useWorkspaceContextStore
      .getState()
      .setContext(workspaceOwnerContext(workspace));
  } catch {
    return false;
  }
  return isWorkspaceIdInScopingContext(workspaceId);
}

function opensOutsideContextScoping(workspaceId: string): boolean {
  return (
    isPairedComputerId(workspaceId) ||
    isWorkspaceIdInScopingContext(workspaceId)
  );
}

export function openInWorkspaceContext(
  workspaceId: string,
  open: () => void,
): void {
  if (opensOutsideContextScoping(workspaceId)) {
    open();
    return;
  }
  void switchContextForWorkspace(workspaceId).then((ready): void => {
    if (ready) open();
  });
}

export async function openInWorkspaceContextAsync(
  workspaceId: string,
  open: () => void | Promise<unknown>,
): Promise<void> {
  if (!opensOutsideContextScoping(workspaceId)) {
    const ready = await switchContextForWorkspace(workspaceId);
    if (!ready) return;
  }
  await open();
}
