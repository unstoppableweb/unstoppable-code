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
  /**
   * What a Bot's settings offer as Pinned projects (CAN-7405): the
   * sidebar's projects in its selected context, or, for a Bot whose scope
   * is decided, the projects that scope owns (CAN-10683 rule D).
   */
  readonly offered: readonly BotIdentityProject[];
  /**
   * Every saved project, in any context (CAN-10216): a Bot's pins stay its
   * own whichever context the sidebar shows, so their names come from here.
   */
  readonly all: readonly BotIdentityProject[];
  /**
   * `offered` as the sidebar items they come from, in sidebar order: what
   * Home's project picker lists (CAN-10616 P7).
   */
  readonly offeredItems: readonly SidebarItem[];
  /** Every saved project with its owner, in any context. */
  readonly saved: readonly SidebarItem[];
}

/**
 * The projects for a Bot's pins. The main window loads the sidebar list at
 * start. The Bot window and the docked Bot page never do, so there this
 * reads the saved projects once, as the sidebar list does, rather than
 * loading the whole sidebar (its drift and pull request reads).
 */
export function useBotPinProjects(
  /** The Bot's decided scope (`BotScopeView.scope`); `null` as before. */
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
