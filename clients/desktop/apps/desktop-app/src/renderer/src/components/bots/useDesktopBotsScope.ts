import { useMemo } from 'react';
import type { BotsSnapshot } from '@canopy/app-core';
import {
  botScopePinProjects,
  scopeBots,
  type BotScopeChoice,
  type BotsScope,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type { BotsMenuProject } from '@canopy/ui-app/bots';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import {
  workspaceContextLabel,
  workspaceOwnerContext,
} from '@/lib/automationContextScope';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useBotPinProjects } from './useBotPinProjects';

export interface DesktopBotsScope extends BotsScope {
  readonly pinProjectsFor: (bot: BotRecord) => readonly BotsMenuProject[];
  readonly scopeLabel: (scope: WorkspaceContext) => string;
  readonly context: WorkspaceContext | undefined;
  readonly memberships: readonly string[];
  readonly choices: readonly BotScopeChoice[];
  readonly projectOwner: (projectId: string) => WorkspaceContext | null;
  readonly projectName: (projectId: string) => string | null;
}

export function useDesktopBotsScope(raw: BotsSnapshot): DesktopBotsScope {
  const context = useSidebarScopingContext();
  const organizations = useWorkspaceContextStore(
    (state) => state.state.organizations,
  );
  const { saved, offeredItems: inContext } = useBotPinProjects();
  return useMemo((): DesktopBotsScope => {
    const byId = new Map(saved.map((project) => [project.id, project]));
    const projectOwner = (projectId: string): WorkspaceContext | null => {
      const project = byId.get(projectId);
      return project === undefined ? null : workspaceOwnerContext(project);
    };
    const memberships = organizations.map((organization) => organization.id);
    const scoped = scopeBots(raw, { context, projectOwner, memberships });
    const scopeLabel = (scope: WorkspaceContext): string =>
      workspaceContextLabel(scope, organizations);
    const choices = [
      PERSONAL_WORKSPACE_CONTEXT,
      ...organizations.map((organization): WorkspaceContext => ({
        kind: 'organization',
        organizationId: organization.id,
      })),
    ].map((scope) => ({ scope, label: scopeLabel(scope) }));
    const pinProjects = new Map<string, readonly BotsMenuProject[]>();
    return {
      ...scoped,
      pinProjectsFor: (bot) => {
        const { scope } = scoped.viewOf(bot);
        const key = scope === null ? '' : JSON.stringify(scope);
        let projects = pinProjects.get(key);
        if (projects === undefined) {
          projects = botScopePinProjects(
            scope,
            context,
            saved,
            inContext,
            projectOwner,
          ).map((project) => ({ id: project.id, name: project.name }));
          pinProjects.set(key, projects);
        }
        return projects;
      },
      scopeLabel,
      context,
      memberships,
      choices,
      projectOwner,
      projectName: (projectId) => byId.get(projectId)?.name ?? null,
    };
  }, [context, inContext, organizations, raw, saved]);
}
