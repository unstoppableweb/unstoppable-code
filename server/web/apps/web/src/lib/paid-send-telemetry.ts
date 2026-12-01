import { browserTelemetry } from '@/lib/browser-telemetry';

/**
 * Funnel actions for a send that waits on sign-in and a purchase (CAN-4769).
 *
 * `apps/web` has no PostHog client, so these go through Datadog RUM. The names
 * follow the PostHog `category:object_action` convention so a later PostHog
 * transport can reuse them unchanged. Payloads are fixed strings and booleans:
 * never prompt text or amounts.
 */
export type PaidSendSource = 'work_hero' | 'chat_entry' | 'try_it';

/** Which send the pre-send funding gate held (CAN-7493). */
export type PaidSendSurface = 'new_task' | 'follow_up' | 'try_it' | 'handoff';

/** How a held send was released. */
export type PaidSendTrigger = 'checkout' | 'delayed_grant';

/**
 * What the gate knew when a 402 still reached the fallback: `funded` and
 * `unknown` mean the gate leaked, `skipped` is a send the gate never covers.
 */
export type PaidSendRefusedGate = 'funded' | 'unknown' | 'skipped';

export type PaidSendCancelReason =
  | 'checkout_closed'
  | 'cannot_purchase'
  | 'fetch_failed'
  // Another tab, or an earlier mount of the view, already claimed the send.
  | 'claimed_elsewhere'
  // The send waited past the 24h draft lifetime and was discarded unsent.
  | 'expired';

/** The own sources the first-visit card and the provider list connect. */
export type PaidSendOwnSource = 'anthropic' | 'openai' | 'gateway';

/** Where an own source was connected from. */
export type PaidSendConnectSurface =
  | 'first_visit_card'
  | 'choose_provider'
  // The first-run chooser under the New Task composer.
  | 'first_run_choice';

type PaidSendAction =
  | {
      readonly name: 'paid_send:connect_providers_shown';
      readonly payload?: undefined;
    }
  | {
      readonly name: 'paid_send:connect_providers_skipped';
      readonly payload: { readonly connected: boolean };
    }
  | {
      readonly name: 'paid_send:provider_key_saved';
      readonly payload: {
        readonly provider: PaidSendOwnSource;
        readonly surface: PaidSendConnectSurface;
      };
    }
  | {
      readonly name: 'paid_send:own_key_send';
      readonly payload: { readonly surface: PaidSendSurface };
    }
  | {
      readonly name: 'paid_send:own_key_limit';
      readonly payload: { readonly surface: PaidSendSurface };
    }
  | {
      readonly name: 'paid_send:prompt_save';
      readonly payload: {
        readonly source: PaidSendSource;
        readonly is_signed_in: boolean;
      };
    }
  | {
      readonly name: 'paid_send:prompt_save_failed';
      readonly payload: { readonly reason: 'storage' };
    }
  | {
      readonly name: 'paid_send:prompt_resume';
      readonly payload: { readonly is_funded: boolean };
    }
  | { readonly name: 'paid_send:checkout_start'; readonly payload?: undefined }
  | {
      readonly name: 'paid_send:prompt_send';
      readonly payload: {
        readonly surface: PaidSendSurface;
        /** Absent for a saved send that was funded at its first read. */
        readonly trigger?: PaidSendTrigger;
      };
    }
  | {
      readonly name: 'paid_send:prompt_cancel';
      readonly payload: {
        readonly reason: PaidSendCancelReason;
        readonly surface: PaidSendSurface;
      };
    }
  | {
      readonly name: 'paid_send:gate_open';
      readonly payload: {
        readonly surface: PaidSendSurface;
        readonly balance: 'empty' | 'overdrawn' | 'unknown';
      };
    }
  | {
      readonly name: 'paid_send:purchase_unavailable';
      readonly payload: { readonly surface: PaidSendSurface };
    }
  | {
      readonly name: 'paid_send:credits_wait';
      readonly payload: { readonly surface: PaidSendSurface };
    }
  | {
      readonly name: 'paid_send:send_refused';
      readonly payload: {
        readonly surface: PaidSendSurface;
        readonly gate: PaidSendRefusedGate;
      };
    }
  | {
      readonly name: 'paid_send:desktop_doorway';
      readonly payload: {
        readonly placement: 'notice' | 'first_run' | 'unavailable';
      };
    }
  | {
      readonly name: 'paid_send:auth_handoff';
      readonly payload: { readonly mode: 'signup' };
    };

/** Best-effort RUM. A collector failure must never reach the composer. */
export function recordPaidSendAction(action: PaidSendAction): void {
  try {
    browserTelemetry.addProductAction(action.name, action.payload);
  } catch {
    // Instrumentation is observation, not behavior.
  }
}
