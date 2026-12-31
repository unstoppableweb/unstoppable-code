import {
  MODEL_UNLOCK_POLL_INTERVAL_MS as SHARED_POLL_INTERVAL_MS,
  MODEL_UNLOCK_POLL_MAX_BACKOFF_MS as SHARED_POLL_MAX_BACKOFF_MS,
  MODEL_UNLOCK_POLL_MAX_MS as SHARED_POLL_MAX_MS,
  createModelUnlockIntentStore,
  type ModelUnlockCheckOutcome,
  type ModelUnlockIntentHandlers as SharedModelUnlockIntentHandlers,
  type ModelUnlockPhase as SharedModelUnlockPhase,
  type PendingModelUnlockIntent as SharedPendingModelUnlockIntent,
} from '@canopy/app-state/billing/credits';
import {
  reportClientAppError,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import {
  isBillingIntentIdentifier,
  isModelLibraryUnlockSource,
} from '@canopy/protocol/billing';
import type { DesktopBillingDeepLink } from '@canopy/protocol/billing';
import { announceAiCreditsChanged } from '@/lib/aiCreditsChanged';
import { refreshModelLibraryAccess } from '@/lib/modelLibraryAccess';

export type PendingModelUnlockIntent = SharedPendingModelUnlockIntent;
export type ModelUnlockPhase = SharedModelUnlockPhase;
export type ModelUnlockIntentHandlers = SharedModelUnlockIntentHandlers;

export const MODEL_UNLOCK_POLL_INTERVAL_MS = SHARED_POLL_INTERVAL_MS;
export const MODEL_UNLOCK_POLL_MAX_MS = SHARED_POLL_MAX_MS;
export const MODEL_UNLOCK_POLL_MAX_BACKOFF_MS = SHARED_POLL_MAX_BACKOFF_MS;

const unlockStore = createModelUnlockIntentStore({
  refreshAccess: refreshModelLibraryAccess,
  announceCreditsChanged: announceAiCreditsChanged,
  reportError: (error): void => {
    reportClientAppError(error);
  },
  onBegin: (intent): void => {
    succeedClientOperation('canopy.model_recovery', {
      context: {
        recovery_source: isModelLibraryUnlockSource(intent.source)
          ? intent.source
          : 'desktop',
        ...(isBillingIntentIdentifier(intent.modelId)
          ? { model_id: intent.modelId }
          : {}),
        library_access: 'needs_purchase',
      },
    });
  },
  onAccessConfirmed: (intent): void => {
    succeedClientOperation('canopy.model_access', {
      context: {
        recovery_source: isModelLibraryUnlockSource(intent.source)
          ? intent.source
          : 'desktop',
        ...(isBillingIntentIdentifier(intent.modelId)
          ? { model_id: intent.modelId }
          : {}),
        library_access: 'unlocked',
      },
    });
  },
});

export const useModelUnlockIntentStore = unlockStore.useStore;

export function setModelUnlockConfirmedListener(
  listener: ((intent: PendingModelUnlockIntent) => void) | null,
): void {
  unlockStore.setConfirmedListener(listener);
}

export function beginModelUnlockIntent(
  intent: PendingModelUnlockIntent,
  intentHandlers: ModelUnlockIntentHandlers = {},
): void {
  unlockStore.begin(intent, intentHandlers);
}

export function clearModelUnlockIntent(requestId?: string): void {
  unlockStore.clear(requestId);
}

export function reconcileModelUnlockIntentAccount(
  accountKey: string | null,
): void {
  unlockStore.reconcileAccount(accountKey);
}

export function checkModelUnlockNow(): Promise<ModelUnlockCheckOutcome> {
  return unlockStore.checkNow();
}

export function handleBillingReturnLink(link: DesktopBillingDeepLink): void {
  unlockStore.handleReturnLink(link);
}

export function retryModelUnlockApply(): Promise<boolean> {
  return unlockStore.retryApply();
}

export function runModelUnlockPolling(requestId: string): () => void {
  return unlockStore.runPolling(requestId);
}
