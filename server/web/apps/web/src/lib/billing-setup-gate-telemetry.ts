import type { BillingReadinessSourceId } from '@canopy/app-state/provider-choice';
import { browserTelemetry } from '@/lib/browser-telemetry';

export type BillingSetupGateSurface = 'web_new_task';

export type BillingSetupGateSource = BillingReadinessSourceId;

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
        readonly gate_source: BillingSetupGateSource;
      };
    };

export function recordBillingSetupGate(event: BillingSetupGateEvent): void {
  try {
    browserTelemetry.addProductAction(event.name, event.payload);
  } catch {}
}
