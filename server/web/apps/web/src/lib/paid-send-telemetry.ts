import { browserTelemetry } from '@/lib/browser-telemetry';

export type PaidSendSource = 'work_hero' | 'chat_entry' | 'try_it';

export type PaidSendSurface = 'new_task' | 'follow_up' | 'try_it' | 'handoff';

export type PaidSendTrigger = 'checkout' | 'delayed_grant';

export type PaidSendRefusedGate = 'funded' | 'unknown' | 'skipped';

export type PaidSendCancelReason =
  | 'checkout_closed'
  | 'cannot_purchase'
  | 'fetch_failed'
  | 'claimed_elsewhere'
  | 'expired';

export type PaidSendOwnSource = 'anthropic' | 'openai' | 'gateway';

export type PaidSendConnectSurface =
  | 'first_visit_card'
  | 'choose_provider'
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

export function recordPaidSendAction(action: PaidSendAction): void {
  try {
    browserTelemetry.addProductAction(action.name, action.payload);
  } catch {}
}
