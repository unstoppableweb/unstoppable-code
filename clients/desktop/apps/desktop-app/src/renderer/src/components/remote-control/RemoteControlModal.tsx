import {
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useShallow } from 'zustand/shallow';
import { Button } from '@/components/shared/Button';
import { DialogModal } from '@/components/shared/DialogModal';
import { CopyButton } from '@/components/shared/CopyButton';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useSubscriptionStatus } from '@/hooks/useSubscriptionStatus';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  getRemoteControlApi,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';
import { ComputerNameLine } from '@/components/remote-control/ComputerNameLine';
import { RemoteControlGuestCta } from '@/components/remote-control/RemoteControlGuestCta';
import { RemoteControlMobileAppsCta } from '@/components/remote-control/RemoteControlMobileAppsCta';
import { RemoteControlPairingQr } from '@/components/remote-control/RemoteControlPairingQr';
import {
  expiresInLabel,
  SAMPLE_REMAINING_MS,
  useRemainingMs,
} from '@/components/remote-control/pairing-countdown';
import {
  IncomingPairingRequestActions,
  IncomingPairingRequestBody,
  IncomingPairingTitle,
  PairedDeviceName,
} from '@/components/remote-access/IncomingPairingRequest';
import { useIncomingPairingResponse } from '@/components/remote-access/incoming-pairing-response';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { useQrCodeDataUrl } from '@/hooks/useQrCodeDataUrl';
import type {
  CanopyCloudAccountPublicState,
  RemoteControlOpenPairingWindowResult,
  RemoteIncomingPairing,
} from '@canopy/desktop-shared/types';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { GUEST_WORK_PRESERVED } from '@/lib/guest-cta-copy';
import { brandText } from '@/lib/brand';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { useCloudAccountSettingsLocation } from '@/lib/navigation/settings-destinations';
import { Notice, Skeleton, Stack } from '@canopy/ui-shared/components';

const CLOUD_NAME = `${brandText.appName} Cloud`;

const OFF_BODY =
  'Control this computer from your phone, a browser, or another computer.';
const OFF_WARNING =
  'A paired device can see and change everything on this computer, including running commands.';
const ENABLE_BUTTON = `Enable ${REMOTE_CONTROL_LABEL}`;
const PAIRING_SUBTITLE = `Scan with your phone or copy the link, or choose this computer in ${REMOTE_CONTROL_LABEL} on another device.`;
const COPY_LINK_LABEL = 'Copy link';
const EXPIRED_BODY = 'The code expired. Paired devices still work.';
const PAIR_DEVICE_BUTTON = 'Pair a device';
const RENEW_CODE_BUTTON = 'Get a new code';
const EXPIRED_LABEL = 'Expired';
const PAIRED_BODY =
  'It can control this computer now. You can remove it anytime in Settings.';
const DONE_BUTTON = 'Done';
const MANAGE_BUTTON = 'Manage';
const OPEN_PAIRING_FAILED = "Couldn't open pairing. Try again.";
const ENABLE_FAILED = `Couldn't turn on ${REMOTE_CONTROL_LABEL}. Try again.`;

function noAccountMessage(accountLocation: string): string {
  return `Connect ${CLOUD_NAME} in ${accountLocation} before enabling ${REMOTE_CONTROL_LABEL.toLowerCase()}.`;
}

const SIGN_IN_BUTTON = `Log in to enable ${REMOTE_CONTROL_LABEL}`;
const GUEST_GATE_TITLE = `Log in to enable ${REMOTE_CONTROL_LABEL}`;
const GUEST_GATE_DESCRIPTION = `An account is what pairs this device with ${REMOTE_CONTROL_LABEL}. ${GUEST_WORK_PRESERVED}`;
const GUEST_GATE_TOAST = `You're all set. Your guest work is synced and ${REMOTE_CONTROL_LABEL} is ready to enable.`;
const OPEN_SETTINGS_BUTTON = 'Open settings';
const ACCOUNT_LOADING_LABEL = `Checking ${CLOUD_NAME} account…`;

interface RemoteControlModalProps {
  onClose: () => void;
  onOpenAccountSettings: () => void;
  onRequestSignIn: () => void;
}

function devicesPairedLabel(count: number): string {
  if (count === 0) return 'No paired devices yet';
  return `${count} paired ${count === 1 ? 'device' : 'devices'}`;
}

interface PairedDevice {
  readonly name: string;
  readonly kind: DeviceKind;
}

type RemoteControlView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'guest' }
  | { readonly kind: 'paired'; readonly device: PairedDevice }
  | { readonly kind: 'request'; readonly request: RemoteIncomingPairing }
  | { readonly kind: 'off' }
  | { readonly kind: 'opening' }
  | { readonly kind: 'pairing'; readonly remainingMs: number }
  | { readonly kind: 'expired' }
  | { readonly kind: 'pairing-failed' };

export function RemoteControlModal({
  onClose,
  onOpenAccountSettings,
  onRequestSignIn,
}: RemoteControlModalProps): JSX.Element {
  const accountLocation = useCloudAccountSettingsLocation();

  const [cloudAccount, setCloudAccount] =
    useState<CanopyCloudAccountPublicState | null>(null);
  const [cloudLoading, setCloudLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const reload = (): void => {
      setCloudLoading(true);
      window.api
        .loadCanopyCloudAccount()
        .then((next) => {
          if (cancelled) return;
          setCloudAccount(next);
        })
        .catch(() => {
          if (cancelled) return;
          setCloudAccount(null);
        })
        .finally(() => {
          if (!cancelled) setCloudLoading(false);
        });
    };

    reload();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
    return (): void => {
      cancelled = true;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
    };
  }, []);

  const cloudReady = isCanopyCloudConnected(cloudAccount);

  const subscription = useSubscriptionStatus();
  const isGuest = isGuestAccount(cloudAccount);

  const {
    rcHydrated,
    allowIncoming,
    pairedCount,
    pendingRequest,
    setAllowIncoming,
    openPairingWindow,
  } = useRemoteControlStore(
    useShallow((store) => ({
      rcHydrated: store.hydrated,
      allowIncoming: store.state.allowIncoming,
      pairedCount: store.state.controllers.length,
      pendingRequest:
        store.context.mode === 'local' && store.state.allowIncoming
          ? (store.state.incomingPairings[0] ?? null)
          : null,
      setAllowIncoming: store.setAllowIncoming,
      openPairingWindow: store.openPairingWindow,
    })),
  );
  const openSettings = useNavigationStore((store) => store.openSettings);
  const requestAnswer = useIncomingPairingResponse(
    pendingRequest?.pairingId ?? null,
  );

  const [busy, setBusy] = useState<'idle' | 'enabling' | 'opening'>('idle');
  const [actionError, setActionError] = useState<InlineFailure | null>(null);
  const [pairingLink, setPairingLink] =
    useState<RemoteControlOpenPairingWindowResult | null>(null);
  const [windowEnded, setWindowEnded] = useState(false);
  const [pairingFailed, setPairingFailed] = useState(false);
  const [pairedDevice, setPairedDevice] = useState<PairedDevice | null>(null);
  const openingCount = useRef(0);
  const autoOpened = useRef(false);

  const showGuestCta = cloudReady && isGuest;
  const accountGated = !cloudReady || showGuestCta;

  const openPairing = useCallback(async (): Promise<void> => {
    setActionError(null);
    setPairingFailed(false);
    setWindowEnded(false);
    setPairedDevice(null);
    setBusy('opening');
    openingCount.current += 1;
    try {
      setPairingLink(await openPairingWindow());
    } catch (err) {
      setPairingLink(null);
      setPairingFailed(true);
      const appError = toAppError(resolveClientAppError(err));
      setActionError(
        appError ? inlineFailure(appError, OPEN_PAIRING_FAILED) : null,
      );
    } finally {
      openingCount.current -= 1;
      setBusy('idle');
    }
  }, [openPairingWindow]);

  useEffect(() => {
    if (!allowIncoming) {
      autoOpened.current = false;
      setPairingLink(null);
      setWindowEnded(false);
      setPairingFailed(false);
      return;
    }
    if (!rcHydrated || cloudLoading || accountGated || autoOpened.current) {
      return;
    }
    autoOpened.current = true;
    void openPairing();
  }, [allowIncoming, rcHydrated, cloudLoading, accountGated, openPairing]);

  useEffect(() => {
    const api = getRemoteControlApi();
    if (!api) return undefined;
    return api.onPairingEvent((event) => {
      switch (event.type) {
        case 'window-closed':
          if (event.reason === 'replaced' && openingCount.current > 0) return;
          setPairingLink(null);
          if (
            event.reason === 'expired' ||
            event.reason === 'replaced' ||
            event.reason === 'closed'
          ) {
            setWindowEnded(true);
          }
          return;
        case 'paired':
          setPairedDevice({ name: event.name, kind: event.kind });
          return;
        case 'window-opened':
        case 'request':
        case 'request-ended':
          return;
      }
    });
  }, []);

  const enable = useCallback(async (): Promise<void> => {
    if (!cloudReady) return;
    setActionError(null);
    setBusy('enabling');
    autoOpened.current = true;
    try {
      await setAllowIncoming(true);
    } catch (err) {
      autoOpened.current = false;
      const appError = toAppError(resolveClientAppError(err));
      setActionError(appError ? inlineFailure(appError, ENABLE_FAILED) : null);
      setBusy('idle');
      return;
    }
    await openPairing();
  }, [cloudReady, setAllowIncoming, openPairing]);

  const manage = useCallback((): void => {
    onClose();
    openSettings('remote-access');
  }, [onClose, openSettings]);

  const remainingMs = useRemainingMs(pairingLink?.expiresAt ?? null);
  const pairingQrSrc = useQrCodeDataUrl(pairingLink?.link ?? null);

  const view = useMemo<RemoteControlView>(() => {
    if (cloudLoading || !rcHydrated) return { kind: 'loading' };
    if (!cloudReady) return { kind: 'signed-out' };
    if (showGuestCta) return { kind: 'guest' };
    if (pairedDevice) return { kind: 'paired', device: pairedDevice };
    if (pendingRequest) return { kind: 'request', request: pendingRequest };
    if (!allowIncoming) return { kind: 'off' };
    if (pairingFailed) return { kind: 'pairing-failed' };
    if (busy === 'opening' || busy === 'enabling') return { kind: 'opening' };
    if (pairingLink && remainingMs !== null && remainingMs > 0) {
      return { kind: 'pairing', remainingMs };
    }
    if (pairingLink === null && !windowEnded) return { kind: 'opening' };
    return { kind: 'expired' };
  }, [
    cloudLoading,
    rcHydrated,
    cloudReady,
    showGuestCta,
    pairedDevice,
    pendingRequest,
    allowIncoming,
    pairingFailed,
    busy,
    pairingLink,
    remainingMs,
    windowEnded,
  ]);

  const signInAffordanceVisible = view.kind === 'signed-out';
  useCurrentUiStateReporter('canopyPortal.modal', {
    open: true,
    busy,
    errorVisible: Boolean(actionError),
    signInAffordanceVisible,
    upgradeCtaVisible: false,
    guestCtaVisible: view.kind === 'guest',
    pairingQrVisible: view.kind === 'pairing' && pairingQrSrc !== null,
  });

  const title =
    view.kind === 'request' ? (
      <IncomingPairingTitle request={view.request} />
    ) : view.kind === 'paired' ? (
      <>
        <PairedDeviceName device={view.device} /> is paired
      </>
    ) : (
      REMOTE_CONTROL_LABEL
    );
  const subtitle =
    view.kind === 'loading' ||
    view.kind === 'signed-out' ||
    view.kind === 'guest' ||
    view.kind === 'off' ? (
      OFF_BODY
    ) : view.kind === 'opening' || view.kind === 'pairing' ? (
      <PairingSubtitle expired={false} />
    ) : view.kind === 'expired' ? (
      <PairingSubtitle expired />
    ) : undefined;
  const pairingStates =
    view.kind === 'opening' ||
    view.kind === 'pairing' ||
    view.kind === 'expired' ||
    view.kind === 'pairing-failed';

  const pairedSummary = pairingStates ? (
    <span
      className="block text-center text-xs fg-secondary"
      data-testid="remote-control-paired-summary"
    >
      {devicesPairedLabel(pairedCount)}
      {' · '}
      <Button
        onClick={manage}
        data-testid="remote-control-manage"
        variant="link"
        data-settings-control="link"
      >
        {MANAGE_BUTTON}
      </Button>
    </span>
  ) : null;

  const footer =
    view.kind === 'request' ? (
      <IncomingPairingRequestActions
        busy={requestAnswer.busy}
        onRespond={requestAnswer.respond}
      />
    ) : view.kind === 'paired' ? (
      <Button
        variant="primary"
        size="compact"
        onClick={onClose}
        data-testid="remote-control-paired-done"
      >
        {DONE_BUTTON}
      </Button>
    ) : view.kind === 'off' || view.kind === 'pairing-failed' ? (
      <>
        {view.kind === 'off' ? (
          <Button
            variant="primary"
            size="compact"
            onClick={() => void enable()}
            disabled={busy !== 'idle'}
            data-testid="remote-control-enable"
          >
            {busy === 'enabling' ? 'Enabling…' : ENABLE_BUTTON}
          </Button>
        ) : null}
        {view.kind === 'pairing-failed' ? (
          <Button
            variant="primary"
            size="compact"
            onClick={() => void openPairing()}
            disabled={busy !== 'idle'}
            data-testid="remote-control-pair-device"
          >
            {PAIR_DEVICE_BUTTON}
          </Button>
        ) : null}
      </>
    ) : undefined;

  return (
    <DialogModal
      onClose={busy === 'enabling' ? (): void => {} : onClose}
      title={title}
      subtitle={subtitle}
      maxWidth="md"
      closeOnBackdrop={busy !== 'enabling'}
      dataTestId="remote-control-modal"
      footer={footer}
    >
      {view.kind === 'loading' ? (
        <p className="text-s fg-secondary">{ACCOUNT_LOADING_LABEL}</p>
      ) : null}

      {view.kind === 'signed-out' ? (
        <Stack gap="item" data-testid="remote-control-no-account">
          <p className="text-s fg-secondary">
            {noAccountMessage(accountLocation)}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              size="compact"
              onClick={onRequestSignIn}
              data-testid="remote-control-sign-in"
            >
              {SIGN_IN_BUTTON}
            </Button>
            <Button
              variant="secondary"
              size="compact"
              onClick={onOpenAccountSettings}
              data-testid="remote-control-open-settings"
            >
              {OPEN_SETTINGS_BUTTON}
            </Button>
          </div>
        </Stack>
      ) : null}

      {view.kind === 'guest' ? (
        <RemoteControlGuestCta
          onCreateAccount={(): void =>
            subscription.startFreeTrial({
              title: GUEST_GATE_TITLE,
              description: GUEST_GATE_DESCRIPTION,
              toastMessage: GUEST_GATE_TOAST,
            })
          }
        />
      ) : null}

      {view.kind === 'off' ? (
        <Notice intent="attention" data-testid="remote-control-off-warning">
          {OFF_WARNING}
        </Notice>
      ) : null}

      {view.kind === 'paired' ? (
        <p
          className="text-s text-pretty fg-secondary"
          data-testid="remote-control-paired"
        >
          {PAIRED_BODY}
        </p>
      ) : null}

      {view.kind === 'request' ? (
        <IncomingPairingRequestBody
          request={view.request}
          error={requestAnswer.error}
        />
      ) : null}

      {view.kind === 'opening' ? (
        <Skeleton
          loading
          label="Opening pairing"
          testId="remote-control-pairing-opening"
        >
          <PairingLink state="sample" />
        </Skeleton>
      ) : null}

      {view.kind === 'pairing' && pairingLink ? (
        <div data-testid="remote-control-pairing">
          <PairingLink
            state="live"
            qrSrc={pairingQrSrc}
            link={pairingLink.link}
            remainingMs={view.remainingMs}
          />
        </div>
      ) : null}

      {view.kind === 'expired' ? (
        <PairingLink
          state="expired"
          onRenew={() => void openPairing()}
          renewDisabled={busy !== 'idle'}
        />
      ) : null}

      {pairedSummary}
      {pairingStates || view.kind === 'off' ? (
        <ComputerNameLine onClose={onClose} />
      ) : null}

      <DesktopErrorBanner
        errorSource="remote-control-action-error"
        className=""
        error={actionError?.error}
        {...(actionError?.details === undefined
          ? {}
          : { details: actionError.details })}
        testId="remote-control-action-error"
      />

      {view.kind === 'signed-out' ||
      view.kind === 'guest' ||
      view.kind === 'off' ? (
        <RemoteControlMobileAppsCta />
      ) : null}
    </DialogModal>
  );
}

function PairingSubtitle({
  expired,
}: {
  readonly expired: boolean;
}): JSX.Element {
  return (
    <span className="grid">
      <span
        aria-hidden={expired ? true : undefined}
        className={`col-start-1 row-start-1 ${expired ? 'invisible' : ''}`}
      >
        {PAIRING_SUBTITLE}
      </span>
      <span
        aria-hidden={expired ? undefined : true}
        className={`col-start-1 row-start-1 ${expired ? '' : 'invisible'}`}
      >
        {EXPIRED_BODY}
      </span>
    </span>
  );
}

type PairingLinkProps =
  | {
      readonly state: 'live';
      readonly qrSrc: string | null;
      readonly link: string;
      readonly remainingMs: number;
    }
  | { readonly state: 'sample' }
  | {
      readonly state: 'expired';
      readonly onRenew: () => void;
      readonly renewDisabled: boolean;
    };

function PairingLink(props: PairingLinkProps): JSX.Element {
  const live = props.state === 'live';
  return (
    <div className="py-4">
      <Stack gap="group">
        <Stack gap="item" align="center">
          {props.state === 'expired' ? (
            <RemoteControlPairingQr qrSrc={null} expired />
          ) : (
            <RemoteControlPairingQr qrSrc={live ? props.qrSrc : null} />
          )}
          <Stack gap="tight" align="center">
            {props.state === 'expired' ? (
              <>
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={props.onRenew}
                  disabled={props.renewDisabled}
                  data-testid="remote-control-pair-device"
                >
                  {RENEW_CODE_BUTTON}
                </Button>
                <p
                  className="text-center text-xs tabular-nums fg-tertiary"
                  data-testid="remote-control-pairing-expired"
                >
                  {EXPIRED_LABEL}
                </p>
              </>
            ) : (
              <>
                <CopyButton
                  value={props.state === 'live' ? props.link : ''}
                  label={COPY_LINK_LABEL}
                  ariaLabel={COPY_LINK_LABEL}
                  title={COPY_LINK_LABEL}
                  variant="secondary"
                  size="compact"
                  {...(live ? { dataTestId: 'remote-control-copy-link' } : {})}
                />
                <p
                  className="text-center text-xs tabular-nums fg-tertiary"
                  {...(live
                    ? { 'data-testid': 'remote-control-pairing-countdown' }
                    : {})}
                >
                  {expiresInLabel(
                    props.state === 'live'
                      ? props.remainingMs
                      : SAMPLE_REMAINING_MS,
                  )}
                </p>
              </>
            )}
          </Stack>
        </Stack>
      </Stack>
    </div>
  );
}
