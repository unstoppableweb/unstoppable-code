import { useChatDetailPreference } from '@/stores/chatDetailStore';
import { CustomizeDiscoveryProvider } from '@canopy/ui-app/customize-discovery';
import { brand } from '@/lib/brand';
import {
  StandardPresentationProvider,
  AlignmentFeedbackContext,
  ChatAppNameProvider,
  ChatDetailProvider,
  ContextMenuPlacementProvider,
  IconStyleProvider,
  LoadingIndicatorStyleProvider,
  HostTooltipProvider,
} from '@canopy/ui-shared/components';
import { PanelTabLiveReorderContext } from '@canopy/ui-shared/components/panels/panel-tab-live-reorder-context';
import { isMacPlatform } from '@canopy/ui-shared/lib/shortcut-platform';
import { usePanelTabLiveReorder } from '@canopy/ui-shared/components/panels/use-panel-tab-live-reorder';
import type { JSX, ReactNode } from 'react';

/** Standard presentation for every desktop window; chat detail follows Appearance. */
export function EarlyAccessUiProviders({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const chatDetail = useChatDetailPreference();

  return (
    <PanelTabLiveReorderContext.Provider value={usePanelTabLiveReorder}>
      <StandardPresentationProvider>
        <ContextMenuPlacementProvider value="cursor">
          <HostTooltipProvider>
            <LoadingIndicatorStyleProvider value={'spinner'}>
              <IconStyleProvider value={'central'}>
                <ChatDetailProvider value={chatDetail}>
                  <ChatAppNameProvider value={brand.displayName}>
                    <CustomizeDiscoveryProvider>
                      <AlignmentFeedbackContext.Provider
                        value={
                          isMacPlatform()
                            ? window.api.requestAlignmentFeedback
                            : null
                        }
                      >
                        {children}
                      </AlignmentFeedbackContext.Provider>
                    </CustomizeDiscoveryProvider>
                  </ChatAppNameProvider>
                </ChatDetailProvider>
              </IconStyleProvider>
            </LoadingIndicatorStyleProvider>
          </HostTooltipProvider>
        </ContextMenuPlacementProvider>
      </StandardPresentationProvider>
    </PanelTabLiveReorderContext.Provider>
  );
}
