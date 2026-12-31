import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  CreditsNotice,
  type CreditsNoticeOwner,
  type CreditsNoticePurchase,
} from '@canopy/ui-app/credits';
import {
  checkModelUnlockNow,
  clearModelUnlockIntent,
  useModelUnlockIntentStore,
} from '@/lib/modelUnlockIntent';
import { modelUnlockIntentLabel } from '@/lib/modelUnlockLabel';

const UNLOCK_OWNER: CreditsNoticeOwner = { kind: 'unknown' };
const UNLOCK_PURCHASE: CreditsNoticePurchase = { kind: 'elsewhere' };

export interface ModelUnlockPendingBannerProps {
  readonly chatId: string | null | undefined;
}

export function ModelUnlockPendingBanner({
  chatId,
}: ModelUnlockPendingBannerProps): JSX.Element | null {
  const requestId = useModelUnlockIntentStore((state) =>
    chatId !== null &&
    chatId !== undefined &&
    state.intent !== null &&
    state.intent.chatId === chatId &&
    (state.phase === 'waiting' || state.phase === 'timed-out')
      ? state.intent.requestId
      : null,
  );
  const phase = useModelUnlockIntentStore((state) =>
    state.intent !== null && state.intent.requestId === requestId
      ? state.phase
      : null,
  );
  const modelId = useModelUnlockIntentStore((state) =>
    state.intent !== null && state.intent.requestId === requestId
      ? state.intent.modelId
      : null,
  );
  const [checkingRequestId, setCheckingRequestId] = useState<string | null>(
    null,
  );
  const checkingRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  const handleCheckNow = useCallback((): void => {
    if (requestId === null || checkingRef.current === requestId) return;
    if (useModelUnlockIntentStore.getState().intent?.requestId !== requestId) {
      return;
    }
    checkingRef.current = requestId;
    setCheckingRequestId(requestId);
    void checkModelUnlockNow()
      .catch((): void => {})
      .finally((): void => {
        if (checkingRef.current === requestId) checkingRef.current = null;
        if (!mountedRef.current) return;
        setCheckingRequestId((current) =>
          current === requestId ? null : current,
        );
      });
  }, [requestId]);

  const handleDismiss = useCallback((): void => {
    if (requestId !== null) clearModelUnlockIntent(requestId);
  }, [requestId]);

  if (requestId === null || (phase !== 'waiting' && phase !== 'timed-out')) {
    return null;
  }
  const modelLabel = modelUnlockIntentLabel(modelId);
  return (
    <CreditsNotice
      condition="model_locked"
      owner={UNLOCK_OWNER}
      placement="composer"
      purchase={UNLOCK_PURCHASE}
      pending={{
        feedback: null,
        checkNow: {
          timedOut: phase === 'timed-out',
          checking: checkingRequestId === requestId,
          onCheckNow: handleCheckNow,
        },
      }}
      {...(modelLabel === undefined ? {} : { modelLabel })}
      onDismiss={handleDismiss}
    />
  );
}
