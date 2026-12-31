import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import type { DesktopOperationName } from '@canopy/desktop-instrumentation';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import {
  CUSTOMIZE_DUPLICATE_RESULTS_EVENT,
  CUSTOMIZE_INSTALL_END_EVENT,
  CUSTOMIZE_INSTALL_START_EVENT,
  CUSTOMIZE_INTEGRATION_CLICK_EVENT,
  CUSTOMIZE_SEARCH_EVENT,
  setCustomizeTelemetrySink,
  type CustomizeTelemetryEvent,
} from '@canopy/ui-app/capability';

function operationOf(event: CustomizeTelemetryEvent): DesktopOperationName {
  switch (event.name) {
    case CUSTOMIZE_SEARCH_EVENT:
      return 'canopy.customize_search';
    case CUSTOMIZE_DUPLICATE_RESULTS_EVENT:
      return 'canopy.customize_duplicate_results';
    case CUSTOMIZE_INTEGRATION_CLICK_EVENT:
      return 'canopy.customize_integration_click';
    case CUSTOMIZE_INSTALL_START_EVENT:
      return 'canopy.customize_install_start';
    case CUSTOMIZE_INSTALL_END_EVENT:
      return 'canopy.customize_install_end';
  }
}

export function reportDesktopCustomizeEvent(
  event: CustomizeTelemetryEvent,
): void {
  const name = operationOf(event);
  const context = { ...event.properties };
  startClientOperation(name, { context });
  succeedClientOperation(name, { context });
  trackPluginInstalled(event);
}

function trackPluginInstalled(event: CustomizeTelemetryEvent): void {
  if (event.name !== CUSTOMIZE_INSTALL_END_EVENT) return;
  const { properties } = event;
  if (
    properties.install_outcome !== 'success' &&
    properties.install_outcome !== 'partial'
  )
    return;
  trackProductEvent('Capability installed', {
    capability_type: 'plugin',
    install_source: properties.plugin_source,
    install_kind: properties.install_kind,
    install_outcome: properties.install_outcome,
    target_harness_count: properties.target_harness_count,
  });
}

let installed = false;

export function installDesktopCustomizeTelemetry(): void {
  if (installed) return;
  installed = true;
  setCustomizeTelemetrySink(reportDesktopCustomizeEvent);
}
