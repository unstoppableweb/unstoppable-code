import { useCallback, useEffect, useState, type JSX } from 'react';
import { getModelDisplayName } from '@canopy/desktop-shared/types';
import {
  CreditsNotice,
  type CreditsNoticeOwner,
  type CreditsNoticePurchase,
} from '@canopy/ui-app/credits';
import {
  useChatTargetAiCreditsScope,
  useStableAiCreditsScope,
} from '@/lib/aiCreditsScope';
import {
  dismissModelUnlockConfirmation,
  ensureModelUnlockConfirmationBalance,
  selectModelUnlockConfirmationAdded,
  selectModelUnlockConfirmationCredits,
  selectModelUnlockConfirmationForChat,
  useModelUnlockConfirmationStore,
} from '@/lib/modelUnlockConfirmation';
import { readBillingOwnerKey } from '@/lib/openBillingPage';
import type { ChatBannerTarget } from '@/stores/aiCreditsBannerStore';

const UNLOCK_OWNER: CreditsNoticeOwner = { kind: 'unknown' };
const UNLOCK_PURCHASE: CreditsNoticePurchase = { kind: 'elsewhere' };

interface ModelUnlockConfirmedBannerProps {
  target: ChatBannerTarget | null;
  model: string | undefined;
}

export function ModelUnlockConfirmedBanner({
  target,
  model,
}: ModelUnlockConfirmedBannerProps): JSX.Element | null {
  const confirmation = useModelUnlockConfirmationStore((state) =>
    selectModelUnlockConfirmationForChat(state, target),
  );
  const { scope, key: scopeKey } = useStableAiCreditsScope(
    useChatTargetAiCreditsScope(target),
  );
  const requestId = confirmation?.requestId;

  const ownerReadKey =
    requestId !== undefined && scope !== undefined
      ? `${requestId}|${scopeKey}`
      : null;
  const [ownerRead, setOwnerRead] = useState<{
    key: string;
    owner: string | null;
  } | null>(null);
  useEffect(() => {
    if (ownerReadKey === null) return undefined;
    let cancelled = false;
    const settle = (owner: string | null): void => {
      if (!cancelled) setOwnerRead({ key: ownerReadKey, owner });
    };
    readBillingOwnerKey(scope).then(settle, (): void => settle(null));
    return (): void => {
      cancelled = true;
    };
  }, [ownerReadKey, scope]);
  const owner = ownerRead?.key === ownerReadKey ? ownerRead.owner : undefined;

  const readsBalance =
    confirmation !== null &&
    confirmation.owner === 'personal' &&
    owner === 'personal';
  useEffect(() => {
    if (!readsBalance || requestId === undefined || scope === undefined) {
      return;
    }
    return ensureModelUnlockConfirmationBalance(requestId, scope, scopeKey);
  }, [readsBalance, requestId, scope, scopeKey]);
  const credits = useModelUnlockConfirmationStore((state) =>
    readsBalance
      ? selectModelUnlockConfirmationCredits(state, requestId, scopeKey)
      : null,
  );

  const addedCredits = useModelUnlockConfirmationStore((state) =>
    readsBalance
      ? selectModelUnlockConfirmationAdded(state, requestId, scopeKey)
      : null,
  );

  const handleDismiss = useCallback((): void => {
    if (requestId !== undefined) dismissModelUnlockConfirmation(requestId);
  }, [requestId]);

  if (confirmation === null || owner !== confirmation.owner) {
    return null;
  }
  const modelLabel =
    confirmation.modelId !== null && model === confirmation.modelId
      ? getModelDisplayName(model)
      : undefined;
  return (
    <CreditsNotice
      condition="model_locked"
      owner={UNLOCK_OWNER}
      placement="composer"
      purchase={UNLOCK_PURCHASE}
      arrived={{ addedCredits, balanceCredits: credits }}
      {...(modelLabel !== undefined ? { modelLabel } : {})}
      onDismiss={handleDismiss}
    />
  );
}
