'use client';

import { useCallback, type JSX } from 'react';
import {
  CustomizeSidebarModal,
  type CustomizeSidebarLayout,
  type SidebarSurfaceProps,
} from '@canopy/ui-app';
import {
  useSidebarSections,
  type SidebarSectionId,
  type SidebarSectionsStore,
} from '@canopy/app-state';
import type { SidebarNavLayout } from '@canopy/protocol/sidebar';
import { reportWebAppError } from '@/lib/web-app-error';
import type { WebSidebarNavLayoutStore } from './web-sidebar-nav-layout';

export interface WebCustomizeSidebarModalProps {
  readonly navLayout: SidebarNavLayout;
  /** The rail's nav actions: a key with none isn't listed. */
  readonly navItemActions: SidebarSurfaceProps['navItemActions'];
  /** The Orchestrator row shows (Bots off or unavailable). */
  readonly appAdvisorShown: boolean;
  readonly botsSectionShown: boolean;
  readonly sections: SidebarSectionsStore;
  readonly navLayoutStore: WebSidebarNavLayoutStore;
  readonly onClose: () => void;
}

/**
 * The web's host for the shared Customize sidebar: the rows this rail can
 * open, and the account's nav and section layout in this browser.
 */
export function WebCustomizeSidebarModal({
  navLayout,
  navItemActions,
  appAdvisorShown,
  botsSectionShown,
  sections,
  navLayoutStore,
  onClose,
}: WebCustomizeSidebarModalProps): JSX.Element {
  const sectionLayout = useSidebarSections(
    sections,
    (state) => state.rendered.layout,
  );
  const isNavKeyShown = useCallback(
    (key: string): boolean => {
      if (key === 'app-advisor' && appAdvisorShown) return true;
      if (navItemActions === undefined) return false;
      const action = Object.entries(navItemActions).find(
        ([listed]) => listed === key,
      )?.[1];
      return (
        action !== undefined &&
        (action.href !== undefined || action.onSelect !== undefined)
      );
    },
    [appAdvisorShown, navItemActions],
  );
  const isSectionAvailable = useCallback(
    (section: SidebarSectionId): boolean =>
      section !== 'bots' || botsSectionShown,
    [botsSectionShown],
  );
  const save = useCallback(
    (next: CustomizeSidebarLayout): void => {
      if (!navLayoutStore.save(next.navLayout))
        reportWebAppError(new Error('Could not save the sidebar layout.'));
      // A failed save rolls back in the rail.
      void sections.setLayout(next.sectionLayout);
    },
    [navLayoutStore, sections],
  );
  return (
    <CustomizeSidebarModal
      navLayout={navLayout}
      sectionLayout={sectionLayout}
      isNavKeyShown={isNavKeyShown}
      isSectionAvailable={isSectionAvailable}
      onSave={save}
      onClose={onClose}
    />
  );
}
