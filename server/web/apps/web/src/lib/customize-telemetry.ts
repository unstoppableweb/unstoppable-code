import {
  setCustomizeTelemetrySink,
  type CustomizeInstallRequest,
  type CustomizeTelemetryEvent,
} from '@canopy/ui-app/capability';
import { browserTelemetry } from '@/lib/browser-telemetry';

/**
 * Portal transport for the shared Customize analytics (CAN-6806).
 *
 * `apps/web` has no PostHog client, so these go through Datadog RUM with the
 * same `customize:*` names and properties desktop sends to PostHog. The
 * shared builders bound every payload: enums, counts and positions only.
 */
export function reportWebCustomizeEvent(event: CustomizeTelemetryEvent): void {
  try {
    browserTelemetry.addProductAction(event.name, { ...event.properties });
  } catch {
    // Instrumentation is observation, not behavior.
  }
}

let installed = false;

/** Idempotent; called by the modules that render Customize. */
export function installWebCustomizeTelemetry(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  setCustomizeTelemetrySink(reportWebCustomizeEvent);
}

/** The shared install request for a Portal install target. */
export function remoteControlInstallTelemetryRequest(
  target: 'claude' | 'codex' | 'both' | 'external',
): CustomizeInstallRequest {
  if (target === 'external') return { kind: 'external' };
  return {
    kind: 'providers',
    providers: target === 'both' ? ['claude', 'codex'] : [target],
  };
}
