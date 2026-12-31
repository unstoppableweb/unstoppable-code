import {
  setCustomizeTelemetrySink,
  type CustomizeInstallRequest,
  type CustomizeTelemetryEvent,
} from '@canopy/ui-app/capability';
import { browserTelemetry } from '@/lib/browser-telemetry';

export function reportWebCustomizeEvent(event: CustomizeTelemetryEvent): void {
  try {
    browserTelemetry.addProductAction(event.name, { ...event.properties });
  } catch {}
}

let installed = false;

export function installWebCustomizeTelemetry(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  setCustomizeTelemetrySink(reportWebCustomizeEvent);
}

export function remoteControlInstallTelemetryRequest(
  target: 'claude' | 'codex' | 'both' | 'external',
): CustomizeInstallRequest {
  if (target === 'external') return { kind: 'external' };
  return {
    kind: 'providers',
    providers: target === 'both' ? ['claude', 'codex'] : [target],
  };
}
