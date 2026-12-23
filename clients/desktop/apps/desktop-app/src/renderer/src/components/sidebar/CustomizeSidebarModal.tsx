import { type JSX, useCallback } from 'react';
import { LIVE_COLLABORATION_SECTION_LABEL } from '@canopy/ui-app/sharing/live-collaboration-copy';
import {
  CustomizeSidebarModal as SharedCustomizeSidebarModal,
  type CustomizeSidebarLayout,
} from '@canopy/ui-app';
import { isSidebarNavKeyVisible } from '@canopy/desktop-shared/lib/sidebar-nav-layout';
import type { SidebarSectionId } from '@canopy/protocol/sidebar';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  desktopSidebarSectionsStore,
  useDesktopSidebarSections,
} from '@/stores/sidebarSectionsStore';
import { useSidebarStore } from '@/stores/sidebarStore';

export interface CustomizeSidebarModalProps {
  onClose: () => void;
  /** Whether the Bots section shows; without it, it isn't listed. */
  botsVisible: boolean;
  workersVisible: boolean;
  /** `canopy-ledger-enabled`: the Feed shows only while it is on. */
  ledgerEnabled?: boolean;
  /** Shared artifacts shows only while its page is available (CAN-8018). */
  sharedArtifactsVisible?: boolean;
  /**
   * Nav keys the sidebar hides: those of Labs experiments that are off, and
   * the Orchestrator while the Bots section shows it (CAN-8858).
   */
  experimentHiddenKeys?: readonly string[];
}

const NO_HIDDEN_KEYS: readonly string[] = [];

/**
 * Desktop's host for the shared Customize sidebar: the nav layout from
 * preferences (`sidebarNavLayout`) and the section layout from the sidebar
 * sections store (`sidebarSectionLayout`), under desktop's nav visibility.
 */
export function CustomizeSidebarModal({
  onClose,
  botsVisible,
  workersVisible,
  ledgerEnabled = false,
  sharedArtifactsVisible = false,
  experimentHiddenKeys = NO_HIDDEN_KEYS,
}: CustomizeSidebarModalProps): JSX.Element {
  const navLayout = useSidebarStore((s) => s.sidebarNavLayout);
  const setSidebarNavLayout = useSidebarStore((s) => s.setSidebarNavLayout);
  const sectionLayout = useDesktopSidebarSections(
    (state) => state.rendered.layout,
  );
  const isNavKeyShown = useCallback(
    (key: string): boolean =>
      isSidebarNavKeyVisible(key, {
        workersVisible,
        ledgerEnabled,
        sharedArtifactsVisible,
        experimentHiddenKeys,
      }),
    [
      workersVisible,
      ledgerEnabled,
      sharedArtifactsVisible,
      experimentHiddenKeys,
    ],
  );
  const isSectionAvailable = useCallback(
    (section: SidebarSectionId): boolean => section !== 'bots' || botsVisible,
    [botsVisible],
  );
  useCurrentUiStateReporter('sidebar.customizeModal', {
    open: true,
    itemCount: navLayout.order.filter(isNavKeyShown).length,
  });
  const save = useCallback(
    (next: CustomizeSidebarLayout): void => {
      setSidebarNavLayout(next.navLayout);
      // A failed save rolls back in the rail and is reported by the store.
      void desktopSidebarSectionsStore.setLayout(next.sectionLayout);
    },
    [setSidebarNavLayout],
  );
  return (
    <SharedCustomizeSidebarModal
      navLayout={navLayout}
      sectionLayout={sectionLayout}
      isNavKeyShown={isNavKeyShown}
      isSectionAvailable={isSectionAvailable}
      // Desktop's section holds live collaboration (CAN-10741).
      sharedSectionLabel={LIVE_COLLABORATION_SECTION_LABEL}
      onSave={save}
      onClose={onClose}
    />
  );
}
