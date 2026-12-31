import { useEffect, useMemo, useState } from 'react';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { botScopePinProjects } from '@canopy/app-state/bots';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { BotIdentityProject } from '@canopy/ui-app/bots';
import { useProjectsInSidebarContext } from '@/hooks/useAutomationScope';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { workspaceOwnerContext } from '@/lib/automationContextScope';
import {
  filterVisibleWorkspaceItems,
  useProjectsStore,
} from '@/stores/projectsStore';

const NO_PROJECTS: SidebarItem[] = [];

export interface BotPinProjects {
  readonly offered: readonly BotIdentityProject[];
  readonly all: readonly BotIdentityProject[];
  readonly offeredItems: readonly SidebarItem[];
  readonly saved: readonly SidebarItem[];
}

export function useBotPinProjects(
  scope: WorkspaceContext | null = null,
): BotPinProjects {
  const sidebarLoaded = useProjectsStore((state) => state.hasHydratedProjects);
  const sidebarProjects = useProjectsStore((state) => state.projects);
  const [read, setRead] = useState<SidebarItem[] | null>(null);
  useEffect(() => {
    if (sidebarLoaded) return undefined;
    let cancelled = false;
    void window.api
      .loadProjects()
      .then((file) => {
        if (!cancelled) setRead(filterVisibleWorkspaceItems(file.items));
      })
      .catch((error: unknown) => reportClientAppError(error));
    return (): void => {
      cancelled = true;
    };
  }, [sidebarLoaded]);
  const saved = sidebarLoaded ? sidebarProjects : (read ?? NO_PROJECTS);
  const inContext = useProjectsInSidebarContext(saved);
  const context = useSidebarScopingContext();
  return useMemo(() => {
    const byId = new Map(saved.map((project) => [project.id, project]));
    const offered = botScopePinProjects(
      scope,
      context,
      saved,
      inContext,
      (projectId) => {
        const project = byId.get(projectId);
        return project === undefined ? null : workspaceOwnerContext(project);
      },
    );
    return {
      offered: offered.map((project) => ({
        id: project.id,
        name: project.name,
      })),
      all: saved.map((project) => ({ id: project.id, name: project.name })),
      offeredItems: [...offered].sort((a, b) => a.order - b.order),
      saved,
    };
  }, [context, inContext, saved, scope]);
}
