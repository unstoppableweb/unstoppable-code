import { type JSX, useCallback, useState } from 'react';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { CloudSyncModal } from '@/components/shared/CloudSyncModal';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';

function isConnectedForSharing(
  account: Parameters<typeof isCanopyCloudConnected>[0],
): boolean {
  return isCanopyCloudConnected(account) && !isGuestAccount(account);
}

export interface ShareGateContext {
  title?: string;
  subtitle?: string;
  description?: string;
}

interface PendingShare {
  context: ShareGateContext;
  proceed: () => void;
  guestBenefits: boolean;
  onCancelled?: () => void;
}

export interface ShareAccess {
  requestShare: (
    context: ShareGateContext,
    proceed: () => void,
    onCancelled?: () => void,
  ) => void;
  shareGateModal: JSX.Element | null;
}

export function useShareAccess(): ShareAccess {
  const [pending, setPending] = useState<PendingShare | null>(null);

  const requestShare = useCallback(
    (
      context: ShareGateContext,
      proceed: () => void,
      onCancelled?: () => void,
    ): void => {
      void (async (): Promise<void> => {
        let guestBenefits = false;
        try {
          const account = await window.api.loadCanopyCloudAccount();
          if (isConnectedForSharing(account)) {
            proceed();
            return;
          }
          guestBenefits = isGuestAccount(account);
        } catch {}
        setPending({
          context,
          proceed,
          guestBenefits,
          ...(onCancelled ? { onCancelled } : {}),
        });
      })();
    },
    [],
  );

  const handleClose = useCallback((): void => {
    const current = pending;
    setPending(null);
    if (!current) return;
    void (async (): Promise<void> => {
      try {
        const account = await window.api.loadCanopyCloudAccount();
        if (isConnectedForSharing(account)) {
          current.proceed();
          return;
        }
      } catch {}
      current.onCancelled?.();
    })();
  }, [pending]);

  const shareGateModal = pending ? (
    <CloudSyncModal
      onClose={handleClose}
      title={pending.context.title}
      subtitle={pending.context.subtitle}
      description={pending.context.description}
      guestBenefits={pending.guestBenefits}
    />
  ) : null;

  return { requestShare, shareGateModal };
}
