import { useEffect } from 'react';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { cloudAccountIdentityKey } from '@canopy/desktop-shared/lib/guest-account';
import { MODEL_LIBRARY_UNLOCK_COPY } from '@canopy/ui-shared/components';
import {
  hasAiCreditsArrivalSession,
  reconcileAiCreditsArrivalAccount,
  suspendAiCreditsArrivalAccount,
} from '@/lib/aiCreditsArrivalConfirmation';
import { useNavigationScopeKey } from '@/lib/aiCreditsScope';
import { ensureModelLibraryAccessSubscribed } from '@/lib/modelLibraryAccess';
import {
  hasModelUnlockConfirmationSession,
  reconcileModelUnlockConfirmationAccount,
  recordModelUnlockConfirmation,
  suspendModelUnlockConfirmationAccount,
  useModelUnlockConfirmationStore,
} from '@/lib/modelUnlockConfirmation';
import {
  checkModelUnlockNow,
  clearModelUnlockIntent,
  handleBillingReturnLink,
  reconcileModelUnlockIntentAccount,
  runModelUnlockPolling,
  setModelUnlockConfirmedListener,
  useModelUnlockIntentStore,
  type PendingModelUnlockIntent,
} from '@/lib/modelUnlockIntent';
import { useGitHubStore } from '@/stores/githubStore';
import {
  hasAiCreditsHandoffs,
  reconcileAiCreditsHandoffAccount,
  suspendAiCreditsHandoffAccount,
  useAiCreditsHandoffStore,
  type AiCreditsHandoffAccountIdentity,
} from '@/stores/aiCreditsHandoffStore';

export function useModelUnlockReturn(): void {
  const pollingRequestId = useModelUnlockIntentStore((state) =>
    state.phase === 'waiting' ? state.intent?.requestId : undefined,
  );
  useEffect(() => {
    if (pollingRequestId === undefined) return undefined;
    return runModelUnlockPolling(pollingRequestId);
  }, [pollingRequestId]);

  useEffect(() => {
    let accountReadGeneration = 0;
    let accountReadPending = false;
    let active = true;
    let queuedConfirmation: PendingModelUnlockIntent | null = null;
    ensureModelLibraryAccessSubscribed();
    setModelUnlockConfirmedListener((intent): void => {
      useGitHubStore
        .getState()
        .addToast(MODEL_LIBRARY_UNLOCK_COPY.confirmed, 'success');
      if (intent.chatId === null) return;
      if (useModelUnlockConfirmationStore.getState().accountReady) {
        recordModelUnlockConfirmation(intent);
      } else {
        queuedConfirmation = intent;
      }
    });
    const unsubscribeReturn = window.api?.onDeepLinkBillingUnlocked?.(
      handleBillingReturnLink,
    );
    const handleFocus = (): void => {
      if (
        !accountReadPending &&
        Object.values(useAiCreditsHandoffStore.getState().records).some(
          (record) => record.identityUnverified,
        )
      ) {
        handleAccountChanged();
      }
      const { phase } = useModelUnlockIntentStore.getState();
      if (phase === 'waiting' || phase === 'timed-out') {
        void checkModelUnlockNow();
      }
    };
    const handleAccountChanged = (): void => {
      if (
        useModelUnlockIntentStore.getState().intent === null &&
        !hasModelUnlockConfirmationSession() &&
        !hasAiCreditsArrivalSession() &&
        !hasAiCreditsHandoffs()
      ) {
        return;
      }
      const generation = ++accountReadGeneration;
      accountReadPending = true;
      suspendModelUnlockConfirmationAccount();
      suspendAiCreditsArrivalAccount();
      suspendAiCreditsHandoffAccount();
      const reconcile = (
        accountKey: string | null,
        handoffIdentity: AiCreditsHandoffAccountIdentity,
      ): void => {
        if (!active || generation !== accountReadGeneration) return;
        accountReadPending = false;
        reconcileModelUnlockIntentAccount(accountKey);
        reconcileModelUnlockConfirmationAccount(accountKey);
        if (handoffIdentity.kind !== 'unreadable') {
          reconcileAiCreditsArrivalAccount(accountKey);
        }
        reconcileAiCreditsHandoffAccount(handoffIdentity);
        if (queuedConfirmation?.accountId === accountKey) {
          recordModelUnlockConfirmation(queuedConfirmation);
        }
        queuedConfirmation = null;
      };
      const unreadable = (): void => {
        reconcile(null, { kind: 'unreadable' });
      };
      const loadAccount = window.api?.loadCanopyCloudAccount;
      if (typeof loadAccount !== 'function') {
        unreadable();
        return;
      }
      void Promise.resolve()
        .then(() => loadAccount())
        .then((account): void => {
          if (account.read !== undefined && account.read !== 'ok') {
            unreadable();
            return;
          }
          const accountKey = cloudAccountIdentityKey(account);
          reconcile(
            accountKey,
            accountKey === null
              ? { kind: 'signed-out' }
              : { kind: 'account', key: accountKey },
          );
        }, unreadable);
    };
    window.addEventListener('focus', handleFocus);
    window.addEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      handleAccountChanged,
    );
    return (): void => {
      active = false;
      accountReadGeneration++;
      setModelUnlockConfirmedListener(null);
      unsubscribeReturn?.();
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        handleAccountChanged,
      );
    };
  }, []);

  const navigationKey = useNavigationScopeKey();
  useEffect(
    () => (): void => {
      clearModelUnlockIntent();
    },
    [navigationKey],
  );
}
