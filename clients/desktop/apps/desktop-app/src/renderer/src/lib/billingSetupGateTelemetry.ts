import type { BillingReadinessSourceId } from '@canopy/app-state/provider-choice';
import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import { subscribeDesktopBillingGateTransitions } from '@/stores/billingReadinessRuntime';

const VIEW_OPERATION = 'canopy.billing_setup_gate';
const CLICK_OPERATION = 'canopy.billing_setup_gate_action';
const END_OPERATION = 'canopy.billing_setup_gate_end';

export type BillingSetupGateSurface = 'home' | 'chat' | 'first_run';

export type BillingSetupGateAction =
  | 'connect'
  | 'buy'
  | 'set_up'
  | 'settings_open';

const viewedThisEpisode = new Set<BillingSetupGateSurface>();
let lastViewedSurface: BillingSetupGateSurface | null = null;
const mountedSurfaces = new Map<BillingSetupGateSurface, number>();
let unsubscribe: (() => void) | null = null;

function emit(
  name: typeof VIEW_OPERATION | typeof CLICK_OPERATION | typeof END_OPERATION,
  context: Record<string, string>,
): void {
  startClientOperation(name, { context });
  succeedClientOperation(name, { context });
}

function resetEpisode(): void {
  viewedThisEpisode.clear();
  lastViewedSurface = null;
}

function ensureSubscribed(): void {
  if (unsubscribe !== null) return;
  unsubscribe = subscribeDesktopBillingGateTransitions(
    (transition, readiness) => {
      if (transition === 'ended') {
        const source = readiness.readyIds[0];
        if (lastViewedSurface !== null && source !== undefined) {
          emit(END_OPERATION, {
            gate_surface: lastViewedSurface,
            gate_source: source,
          });
        }
        resetEpisode();
      } else if (transition === 'scope-reset' || transition === 'shown') {
        resetEpisode();
        if (transition === 'shown') {
          for (const surface of mountedSurfaces.keys()) recordView(surface);
        }
      }
    },
  );
}

export function trackBillingSetupGateView(
  surface: BillingSetupGateSurface,
): () => void {
  ensureSubscribed();
  mountedSurfaces.set(surface, (mountedSurfaces.get(surface) ?? 0) + 1);
  recordView(surface);
  return (): void => {
    const count = (mountedSurfaces.get(surface) ?? 1) - 1;
    if (count > 0) mountedSurfaces.set(surface, count);
    else mountedSurfaces.delete(surface);
  };
}

function recordView(surface: BillingSetupGateSurface): void {
  lastViewedSurface = surface;
  if (viewedThisEpisode.has(surface)) return;
  viewedThisEpisode.add(surface);
  emit(VIEW_OPERATION, { gate_surface: surface });
}

export function trackBillingSetupGateClick(options: {
  surface: BillingSetupGateSurface;
  action: BillingSetupGateAction;
  source?: BillingReadinessSourceId;
}): void {
  emit(CLICK_OPERATION, {
    gate_surface: options.surface,
    gate_action: options.action,
    ...(options.source !== undefined ? { gate_source: options.source } : {}),
  });
}
