import { type JSX, useCallback, useRef, useState } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { brandText } from '@/lib/brand';
import { BrandLogo } from '@/components/BrandLogo';
import { DialogModal } from '@/components/shared/DialogModal';
import { CloudAuthPanel } from '@/components/auth/CloudAuthPanel';
import type { CanopyCloudConnectSuccess } from '@/components/auth/useCanopyCloudAuth';
import {
  didGuestMergeFail,
  GUEST_MERGE_FAILURE_MESSAGE,
} from '@/components/auth/guestMergeFailure';
import { isConnectedNonGuest } from '@/stores/cloudConnectGateStore';
import { useGitHubStore } from '@/stores/githubStore';

interface CloudSyncModalProps {
  onClose: () => void;
  title?: string;
  subtitle?: string | null;
  description?: string;
  toastMessage?: string;
  guestBenefits?: boolean;
  reauthenticate?: boolean;
  onSignedIn?: () => void;
}

const DEFAULT_TITLE = `${brandText.appName} Cloud`;
const DEFAULT_SUBTITLE = `Connect your account to access team features, ${REMOTE_CONTROL_LABEL}, and sync across devices.`;
const DEFAULT_TOAST_MESSAGE = "You're signed in.";
const SUCCESS_TOAST_TITLE = 'Signed in';

export function CloudSyncModal({
  onClose,
  title = DEFAULT_TITLE,
  subtitle = DEFAULT_SUBTITLE,
  description,
  toastMessage,
  guestBenefits = false,
  reauthenticate = false,
  onSignedIn,
}: CloudSyncModalProps): JSX.Element {
  const oauthCtaRef = useRef<HTMLButtonElement | null>(null);
  const connectHandledRef = useRef(false);
  const [authPending, setAuthPending] = useState(false);

  const handleConnectSuccess = useCallback(
    (result: CanopyCloudConnectSuccess): void => {
      if (!isConnectedNonGuest(result.account)) return;
      connectHandledRef.current = true;
      onSignedIn?.();
      const mergeFailed = didGuestMergeFail(result, guestBenefits);
      const baseMessage = toastMessage ?? DEFAULT_TOAST_MESSAGE;
      const message = mergeFailed
        ? GUEST_MERGE_FAILURE_MESSAGE
        : result.replacedManualKey
          ? `${baseMessage} Your saved API key was replaced by this login.`
          : baseMessage;
      useGitHubStore
        .getState()
        .addToast(message, mergeFailed ? 'warning' : 'success', undefined, {
          category: 'Account',
          title: mergeFailed ? 'Guest work not synced' : SUCCESS_TOAST_TITLE,
          persistent: true,
          forceInApp: true,
        });
      onClose();
    },
    [guestBenefits, onClose, onSignedIn, toastMessage],
  );

  const handleReadyToContinue = useCallback((): void => {
    if (reauthenticate) return;
    if (!connectHandledRef.current) onClose();
  }, [onClose, reauthenticate]);

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <BrandLogo size={18} className="shrink-0" aria-hidden />
          {title}
        </span>
      }
      subtitle={subtitle ?? undefined}
      maxWidth="md"
      headerBorder={false}
      headerSpacing="tight"
      trapFocus
      initialFocusRef={oauthCtaRef}
      closeOnBackdrop={!authPending}
      closeOnEscape={!authPending}
      showCloseButton={!authPending}
      dataTestId="cloud-sync-modal"
    >
      <CloudAuthPanel
        layout="modal"
        lead={description ?? (subtitle === null ? undefined : null)}
        allowApiKeyFallback={!guestBenefits}
        oauthCtaRef={oauthCtaRef}
        onAuthPendingChange={setAuthPending}
        onConnectSuccess={handleConnectSuccess}
        onReadyToContinue={handleReadyToContinue}
      />
    </DialogModal>
  );
}
