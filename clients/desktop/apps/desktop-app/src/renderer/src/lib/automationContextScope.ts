import { isResourceOwnerInContext } from '@canopy/ui-app/capability';
import {
  type AppAdvisorWatcherSummary,
  type AutomationAction,
  type ScheduledActivity,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { SharedAutomationSummary } from '@canopy/protocol/automations';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
  type WorkspaceContextOrganization,
} from '@canopy/protocol/workspace-context';
import { workspaceOwnerMatchesContext } from '@canopy/execution-engine/lib/workspace-owner';
import {
  automationRunsInMessage,
  workspaceContextDisplayLabel,
} from '@canopy/execution-engine/lib/automation-context-copy';
import { isGlobalPipelineAutomationAction } from '@canopy/desktop-shared/lib/automation-pipeline-target';
import { automationActionWorkspaceId } from '@/components/panels/automations/automations-panel-data';

type ScopedWorkspace = Pick<SidebarItem, 'id' | 'owner'>;

export function isWorkspaceInContext(
  workspace: ScopedWorkspace,
  context: WorkspaceContext | undefined,
  linkedPersonalIds: ReadonlySet<string>,
): boolean {
  return (
    workspaceOwnerMatchesContext(workspace.owner, context) ||
    (context?.kind === 'organization' &&
      workspace.owner === undefined &&
      linkedPersonalIds.has(workspace.id))
  );
}

function isTargetWorkspaceInContext(
  workspaceId: string | undefined,
  projectsById: ReadonlyMap<string, ScopedWorkspace>,
  context: WorkspaceContext | undefined,
  linkedPersonalIds: ReadonlySet<string>,
): boolean {
  if (context === undefined) return true;
  if (workspaceId === undefined || isBotProjectId(workspaceId)) return true;
  const workspace = projectsById.get(workspaceId);
  if (!workspace) return true;
  return isWorkspaceInContext(workspace, context, linkedPersonalIds);
}

export function isAutomationInContext(
  activity: { action: AutomationAction; executionContext?: string },
  projectsById: ReadonlyMap<string, ScopedWorkspace>,
  context: WorkspaceContext | undefined,
  linkedPersonalIds: ReadonlySet<string>,
): boolean {
  if (context === undefined) return true;
  if (isGlobalPipelineAutomationAction(activity.action))
    return (
      (activity.executionContext ?? 'personal') ===
      serializeWorkspaceContext(context)
    );
  return isTargetWorkspaceInContext(
    automationActionWorkspaceId(activity.action),
    projectsById,
    context,
    linkedPersonalIds,
  );
}

export function isWatcherInContext(
  watcher: Pick<AppAdvisorWatcherSummary, 'destination'>,
  projectsById: ReadonlyMap<string, ScopedWorkspace>,
  context: WorkspaceContext | undefined,
  linkedPersonalIds: ReadonlySet<string>,
): boolean {
  return isTargetWorkspaceInContext(
    watcher.destination.projectId,
    projectsById,
    context,
    linkedPersonalIds,
  );
}

export function isSharedAutomationInContext(
  summary: Pick<SharedAutomationSummary, 'owner'>,
  context: WorkspaceContext | undefined,
  personalOrganizationId: string | null = null,
): boolean {
  return isResourceOwnerInContext(
    summary.owner,
    context,
    personalOrganizationId,
  );
}

export function workspaceContextLabel(
  context: WorkspaceContext,
  organizations: readonly Pick<WorkspaceContextOrganization, 'id' | 'name'>[],
  unknownOrganizationLabel?: string,
): string {
  return workspaceContextDisplayLabel(
    context,
    organizations,
    unknownOrganizationLabel,
  );
}

export function automationRunsInLabel(
  activity: Pick<ScheduledActivity, 'enabled' | 'executionContext'>,
  organizations: readonly Pick<WorkspaceContextOrganization, 'id' | 'name'>[],
): string | null {
  const context: WorkspaceContext | null =
    activity.executionContext === undefined
      ? activity.enabled
        ? { kind: 'personal' }
        : null
      : parseWorkspaceContext(activity.executionContext);
  return context
    ? automationRunsInMessage(workspaceContextLabel(context, organizations))
    : null;
}

export function isAccountInWorkspaceContext(
  workspace: ScopedWorkspace,
  organizations: readonly Pick<WorkspaceContextOrganization, 'id'>[],
): boolean {
  const { owner } = workspace;
  return (
    owner === undefined ||
    organizations.some(
      (organization) => organization.id === owner.organizationId,
    )
  );
}

export function workspaceOwnerContext(
  workspace: ScopedWorkspace,
): WorkspaceContext {
  return workspace.owner === undefined
    ? { kind: 'personal' }
    : { kind: 'organization', organizationId: workspace.owner.organizationId };
}

export function indexProjectsById<T extends ScopedWorkspace>(
  projects: readonly T[],
): ReadonlyMap<string, T> {
  return new Map(projects.map((project) => [project.id, project]));
}
