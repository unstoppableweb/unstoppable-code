import { useEffect, useMemo, useState } from 'react';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { BotIdentityProject } from '@canopy/ui-app/bots';
import { useProjectsInSidebarContext } from '@/hooks/useAutomationScope';
import {
  filterVisibleWorkspaceItems,
  useProjectsStore,
} from '@/stores/projectsStore';

const NO_PROJECTS: SidebarItem[] = [];

export interface BotPinProjects {
  /**
   * What a Bot's settings offer as Pinned projects (CAN-7405): the
   * sidebar's projects in its selected context.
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
}

/**
 * The projects for a Bot's pins. The main window loads the sidebar list at
 * start. The Bot window and the docked Bot page never do, so there this
 * reads the saved projects once, as the sidebar list does, rather than
 * loading the whole sidebar (its drift and pull request reads).
 */
export function useBotPinProjects(): BotPinProjects {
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
  return useMemo(
    () => ({
      offered: inContext.map((project) => ({
        id: project.id,
        name: project.name,
      })),
      all: saved.map((project) => ({ id: project.id, name: project.name })),
      offeredItems: [...inContext].sort((a, b) => a.order - b.order),
    }),
    [inContext, saved],
  );
}
