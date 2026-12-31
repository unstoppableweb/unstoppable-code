import type { ProviderSourceId } from '@canopy/app-state/provider-choice';
import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';

const VIEW_OPERATION = 'canopy.credits_recovery';
const CLICK_OPERATION = 'canopy.credits_recovery_action';

export type CreditsRecoverySurface =
  | 'chat_banner'
  | 'turn_error'
  | 'model_recovery';

export type CreditsRecoveryTrigger =
  | 'preflight'
  | 'failed_turn'
  | 'no_dispatchable_model'
  | 'model_select'
  | 'billing_mode_switch';

export type CreditsRecoveryAction =
  | 'provider_sign_in'
  | 'account_sign_in'
  | 'credits_purchase'
  | 'retry'
  | 'dismiss'
  | 'provider_switch_open'
  | 'provider_use';

export type CreditsRecoveryProvider = ProviderSourceId;

export const CREDITS_RECOVERY_VIEW_WINDOW_MS = 10 * 60 * 1000;
const MAX_TRACKED_VIEWS = 200;

const lastViewAt = new Map<string, number>();

function emit(
  name: typeof VIEW_OPERATION | typeof CLICK_OPERATION,
  context: Record<string, string>,
): void {
  startClientOperation(name, { context });
  succeedClientOperation(name, { context });
}

export function trackCreditsRecoveryView(options: {
  surface: CreditsRecoverySurface;
  trigger: CreditsRecoveryTrigger;
  dedupeKey: string;
  now?: number;
}): void {
  const now = options.now ?? Date.now();
  const key = `${options.surface}|${options.trigger}|${options.dedupeKey}`;
  const previous = lastViewAt.get(key);
  if (
    previous !== undefined &&
    now - previous < CREDITS_RECOVERY_VIEW_WINDOW_MS
  )
    return;
  lastViewAt.delete(key);
  lastViewAt.set(key, now);
  if (lastViewAt.size > MAX_TRACKED_VIEWS) {
    const oldest = lastViewAt.keys().next();
    if (!oldest.done) lastViewAt.delete(oldest.value);
  }
  emit(VIEW_OPERATION, {
    recovery_surface: options.surface,
    recovery_trigger: options.trigger,
  });
}

export function trackCreditsRecoveryClick(options: {
  surface: CreditsRecoverySurface;
  action: CreditsRecoveryAction;
  provider?: CreditsRecoveryProvider;
}): void {
  emit(CLICK_OPERATION, {
    recovery_surface: options.surface,
    recovery_action: options.action,
    ...(options.provider !== undefined
      ? { recovery_provider: options.provider }
      : {}),
  });
}
