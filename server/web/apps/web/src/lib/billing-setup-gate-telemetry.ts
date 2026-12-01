import type { BillingReadinessSourceId } from '@canopy/app-state/provider-choice';
import { browserTelemetry } from '@/lib/browser-telemetry';

/**
 * Funnel actions for the billing setup gate, the panel that replaces the New
 * Task composer while no source can pay for a cloud chat.
 *
 * `apps/web` has no PostHog client, so these go through Datadog RUM, like
 * `paid-send-telemetry.ts`. The names match desktop's events
 * (`billing:setup_gate_*`), but desktop reports to PostHog, so each platform
 * has its own funnel. Web records a key's `connect` when the key connects
 * (the own-key row reports only that), where desktop records the click.
 * Payloads are fixed strings: never account, organization or key
 * identifiers.
 */
export type BillingSetupGateSurface = 'web_new_task';

/** A readiness source id: what a click set up, or what became ready. */
export type BillingSetupGateSource = BillingReadinessSourceId;

/** What a click on the gate did. */
export type BillingSetupGateAction = 'connect' | 'buy' | 'set_up';

type BillingSetupGateEvent =
  | {
      readonly name: 'billing:setup_gate_view';
      readonly payload: { readonly gate_surface: BillingSetupGateSurface };
    }
  | {
      readonly name: 'billing:setup_gate_click';
      readonly payload: {
        readonly gate_surface: BillingSetupGateSurface;
        readonly gate_action: BillingSetupGateAction;
        readonly gate_source: BillingSetupGateSource;
      };
    }
  | {
      readonly name: 'billing:setup_gate_end';
      readonly payload: {
        readonly gate_surface: BillingSetupGateSurface;
        /** The first source that became ready, in the readiness order. */
        readonly gate_source: BillingSetupGateSource;
      };
    };

export function recordBillingSetupGate(event: BillingSetupGateEvent): void {
  try {
    browserTelemetry.addProductAction(event.name, event.payload);
  } catch {
    // Instrumentation is observation, not behavior.
  }
}
