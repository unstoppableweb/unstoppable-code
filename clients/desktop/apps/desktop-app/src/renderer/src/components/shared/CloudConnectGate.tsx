import { type JSX, useCallback, useRef } from 'react';
import { CloudSyncModal } from '@/components/shared/CloudSyncModal';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  isConnectedNonGuest,
  useCloudConnectGateStore,
} from '@/stores/cloudConnectGateStore';

export function CloudConnectGate(): JSX.Element | null {
  const pending = useCloudConnectGateStore((s) => s.pending);
  const resolve = useCloudConnectGateStore((s) => s.resolve);
  const signedInRef = useRef(false);
  const handleSignedIn = useCallback((): void => {
    signedInRef.current = true;
  }, []);

  useCurrentUiStateReporter(
    'cloudConnectGate.modal',
    pending ? { open: true } : null,
  );

  const handleClose = useCallback((): void => {
    const current = pending;
    const signedIn = signedInRef.current;
    signedInRef.current = false;
    resolve();
    if (!current) return;
    if (current.context.reauthenticate === true) {
      if (signedIn) current.proceed();
      return;
    }
    void (async (): Promise<void> => {
      try {
        const account = await window.api.loadCanopyCloudAccount();
        if (isConnectedNonGuest(account)) current.proceed();
      } catch {}
    })();
  }, [pending, resolve]);

  if (!pending) return null;

  return (
    <CloudSyncModal
      onClose={handleClose}
      title={pending.context.title}
      subtitle={pending.context.subtitle}
      description={pending.context.description}
      toastMessage={pending.context.toastMessage}
      guestBenefits={pending.context.guestBenefits}
      reauthenticate={pending.context.reauthenticate}
      onSignedIn={handleSignedIn}
    />
  );
}
