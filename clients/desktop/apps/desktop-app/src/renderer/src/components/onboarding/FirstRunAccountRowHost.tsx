import { openAccountScreen } from '@/lib/account-screen';
import { useEffect, useState, type JSX } from 'react';
import {
  aiCreditsHandoffSentence,
  AI_CREDITS_PURCHASE_LABEL,
  AI_CREDITS_REOPEN_BILLING_LABEL,
  Button,
} from '@canopy/ui-shared/components';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  FIRST_RUN_ACCOUNT_CHANGE_LABEL,
  FIRST_RUN_ACCOUNT_CONNECT_LABEL,
  FIRST_RUN_ACCOUNT_WAITING_LABEL,
  FirstRunAccountRow,
  type FirstRunAccountRowState,
} from '@canopy/ui-app/onboarding';
import { BrandLogo } from '@/components/BrandLogo';
import {
  didGuestMergeFail,
  showGuestMergeFailureToast,
} from '@/components/auth/guestMergeFailure';
import {
  useCanopyCloudAuth,
  type CanopyCloudConnectSuccess,
  type UseCanopyCloudAuthResult,
} from '@/components/auth/useCanopyCloudAuth';
import {
  GetAiCreditsCta,
  type GetAiCreditsHandoffState,
} from '@/components/chat/GetAiCreditsCta';
import { aiCreditsHandoffCopy } from '@/components/chat/aiCreditsHandoffCopy';
import {
  invalidateAiCreditsAvailabilityCache,
  useAiCreditsAvailability,
} from '@/hooks/useAiCreditsAvailability';
import { brandText } from '@/lib/brand';
import { announceCanopyCloudAccountChanged } from '@/lib/canopyCloudAccountChange';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';

function handleConnectSuccess(result: CanopyCloudConnectSuccess): void {
  if (didGuestMergeFail(result)) showGuestMergeFailureToast();
}

function accountSignedIn(auth: UseCanopyCloudAuthResult): boolean | null {
  if (auth.loading) return null;
  if (auth.connected) return true;
  return (
    auth.errorMessage !== null &&
    auth.accountInfo !== undefined &&
    auth.account !== null &&
    !isGuestAccount(auth.account)
  );
}

function ChangeAccountButton({
  auth,
}: {
  readonly auth: UseCanopyCloudAuthResult;
}): JSX.Element {
  return (
    <Button
      size="compact"
      onClick={(): void => openAccountScreen({ title: 'Change account' })}
      disabled={auth.busy || auth.oauthPending || !auth.storageAvailable}
      data-testid="first-run-account-action"
    >
      {auth.oauthPending
        ? FIRST_RUN_ACCOUNT_WAITING_LABEL
        : FIRST_RUN_ACCOUNT_CHANGE_LABEL}
    </Button>
  );
}

export function FirstRunAccountRowHost({
  onAction,
}: {
  readonly onAction?: (action: 'connect' | 'buy') => void;
} = {}): JSX.Element {
  const auth = useCanopyCloudAuth({
    autoSaveApiKey: false,
    onConnectSuccess: handleConnectSuccess,
  });
  const signedIn = accountSignedIn(auth);
  const email = auth.accountInfo?.email;
  const credits = useAiCreditsAvailability();
  const accountId = auth.accountInfo?.id ?? null;
  const [creditsAccountId, setCreditsAccountId] = useState<
    string | null | undefined
  >(undefined);
  if (
    !credits.loading &&
    credits.stale !== true &&
    creditsAccountId !== accountId
  ) {
    setCreditsAccountId(accountId);
  }
  const creditsSettling =
    credits.loading ||
    (credits.stale === true && creditsAccountId !== accountId);
  const creditsReady = credits.eligible && !creditsSettling;
  const [errorOwner, setErrorOwner] = useState<{
    readonly message: string;
    readonly accountId: string | null;
    readonly dismissed: boolean;
  } | null>(null);
  if ((errorOwner?.message ?? null) !== auth.errorMessage) {
    setErrorOwner(
      auth.errorMessage === null
        ? null
        : { message: auth.errorMessage, accountId, dismissed: false },
    );
  } else if (
    errorOwner !== null &&
    !errorOwner.dismissed &&
    errorOwner.accountId !== accountId
  ) {
    setErrorOwner({ ...errorOwner, dismissed: true });
  }
  const attention =
    errorOwner !== null &&
    !errorOwner.dismissed &&
    errorOwner.message === auth.errorMessage &&
    errorOwner.accountId === accountId
      ? errorOwner.message
      : null;
  const [handoff, setHandoff] = useState<GetAiCreditsHandoffState | null>(null);
  useEffect(() => {
    if (signedIn !== true) setHandoff(null);
  }, [signedIn]);
  const activeHandoff = signedIn === true ? handoff : null;

  const state: FirstRunAccountRowState =
    activeHandoff !== null
      ? {
          kind: 'handoff',
          message: aiCreditsHandoffSentence(
            aiCreditsHandoffCopy(activeHandoff.feedback),
          ),
        }
      : creditsReady
        ? { kind: 'ready' }
        : { kind: 'offer' };

  let action: JSX.Element | null;
  if (signedIn !== true) {
    action = (
      <Button
        size="compact"
        disabled={signedIn === null}
        onClick={(): void => {
          onAction?.('connect');
          useCloudConnectGateStore
            .getState()
            .requestConnect({}, () =>
              announceCanopyCloudAccountChanged('same-account-refresh'),
            );
        }}
        data-testid="first-run-account-action"
      >
        {FIRST_RUN_ACCOUNT_CONNECT_LABEL}
      </Button>
    );
  } else if (activeHandoff === null && creditsReady) {
    action = <ChangeAccountButton auth={auth} />;
  } else if (activeHandoff === null && creditsSettling) {
    action = null;
  } else {
    action = (
      <span className="flex items-center gap-2">
        {activeHandoff !== null &&
          activeHandoff.feedback !== 'check-failed' && (
            <Button
              size="compact"
              onClick={(): void => activeHandoff.onReopenBilling?.()}
              disabled={
                activeHandoff.onReopenBilling === undefined ||
                activeHandoff.reopenPending ||
                activeHandoff.reopenDisabled
              }
              data-testid="first-run-account-reopen-billing"
            >
              {AI_CREDITS_REOPEN_BILLING_LABEL}
            </Button>
          )}
        <GetAiCreditsCta
          label={AI_CREDITS_PURCHASE_LABEL}
          onCovered={(): void => invalidateAiCreditsAvailabilityCache()}
          disabled={credits.loading}
          handoffLayout="compact"
          billingDestination="browser"
          onHandoffChange={(next): void => {
            if (next !== null && handoff === null) onAction?.('buy');
            setHandoff(next);
          }}
          dataTestId="first-run-account-action"
        />
      </span>
    );
  }

  return (
    <FirstRunAccountRow
      state={state}
      logo={<BrandLogo size={16} aria-hidden />}
      appName={brandText.appName}
      signedIn={signedIn}
      account={
        email ? (
          <span
            className={POSTHOG_REPLAY_BLOCK_CLASS}
            data-testid="first-run-account-identity"
          >
            {email}
          </span>
        ) : undefined
      }
      action={action}
      attention={attention}
    />
  );
}
