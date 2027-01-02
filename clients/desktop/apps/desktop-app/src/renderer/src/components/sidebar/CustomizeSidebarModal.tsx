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
  botsVisible: boolean;
  workersVisible: boolean;
  ledgerEnabled?: boolean;
  sharedArtifactsVisible?: boolean;
  decisionsVisible?: boolean;
  experimentHiddenKeys?: readonly string[];
}

const NO_HIDDEN_KEYS: readonly string[] = [];

export function CustomizeSidebarModal({
  onClose,
  botsVisible,
  workersVisible,
  ledgerEnabled = false,
  sharedArtifactsVisible = false,
  decisionsVisible = false,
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
        decisionsVisible,
        experimentHiddenKeys,
      }),
    [
      workersVisible,
      ledgerEnabled,
      sharedArtifactsVisible,
      decisionsVisible,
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
      sharedSectionLabel={LIVE_COLLABORATION_SECTION_LABEL}
      onSave={save}
      onClose={onClose}
    />
  );
}
