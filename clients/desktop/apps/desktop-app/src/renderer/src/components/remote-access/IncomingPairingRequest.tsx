import type { JSX } from 'react';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { Button, LoadingSpinner, Stack } from '@canopy/ui-shared/components';
import { RemoteControlPairingCode } from '@canopy/ui-shared/components/RemoteControlPairingCode';
import { deviceKindLabel } from '@canopy/ui-app/remote-control';
import type { RemoteIncomingPairing } from '@canopy/desktop-shared/types';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { brandText } from '@/lib/brand';
import type { InlineFailure } from '@/lib/inline-app-error';
import type { IncomingPairingAnswer } from './incoming-pairing-response';

const HOSTED_AGENTS_EFFECTS =
  "Agents you connect can start and follow chats, read files and run pipelines. They can't use terminals, answer approvals or delete work.";
const CONTROL_EFFECTS =
  'It will be able to see and change everything on this computer, including running commands.';

export function PairedDeviceName({
  device,
}: {
  readonly device: Pick<RemoteIncomingPairing, 'kind' | 'name'>;
}): JSX.Element {
  return device.kind === 'hosted' ? (
    <>{`${brandText.appName} agents`}</>
  ) : (
    <span className={POSTHOG_REPLAY_MASK_CLASS}>{device.name}</span>
  );
}

export function IncomingPairingTitle({
  request,
}: {
  readonly request: RemoteIncomingPairing;
}): JSX.Element {
  return (
    <>
      <PairedDeviceName device={request} /> wants to control this computer
    </>
  );
}

export interface IncomingPairingRequestBodyProps {
  readonly request: RemoteIncomingPairing;
  readonly error: InlineFailure | null;
}

export function IncomingPairingRequestBody({
  request,
  error,
}: IncomingPairingRequestBodyProps): JSX.Element {
  const hosted = request.kind === 'hosted';
  return (
    <Stack gap="item" data-testid="remote-access-incoming-pairing-body">
      <p
        className="text-s text-pretty fg-secondary"
        data-testid="remote-access-incoming-pairing-kind"
      >
        {hosted
          ? `${deviceKindLabel('hosted')} · Make sure the web page shows the same code.`
          : `${deviceKindLabel(request.kind)} · Make sure it shows the same code.`}
      </p>
      <RemoteControlPairingCode
        code={request.code}
        size="hero"
        data-testid="remote-access-incoming-pairing-code"
      />
      <p className="text-s text-pretty fg-secondary">
        {hosted ? HOSTED_AGENTS_EFFECTS : CONTROL_EFFECTS}
      </p>
      <DesktopErrorBanner
        errorSource="remote-access-incoming-pairing-error"
        className=""
        error={error?.error}
        {...(error?.details === undefined ? {} : { details: error.details })}
        testId="remote-access-incoming-pairing-error"
      />
    </Stack>
  );
}

export interface IncomingPairingRequestActionsProps {
  readonly busy: IncomingPairingAnswer | null;
  readonly onRespond: (approve: boolean) => void;
}

export function IncomingPairingRequestActions({
  busy,
  onRespond,
}: IncomingPairingRequestActionsProps): JSX.Element {
  return (
    <>
      <Button
        variant="secondary"
        size="compact"
        disabled={busy !== null}
        onClick={() => onRespond(false)}
        data-testid="remote-access-incoming-pairing-decline"
      >
        {busy === 'deny' ? (
          <LoadingSpinner className="shrink-0" decorative />
        ) : null}
        Deny
      </Button>
      <Button
        variant="primary"
        size="compact"
        disabled={busy !== null}
        aria-busy={busy === 'allow'}
        onClick={() => onRespond(true)}
        data-testid="remote-access-incoming-pairing-allow"
      >
        {busy === 'allow' ? (
          <LoadingSpinner className="shrink-0" decorative />
        ) : null}
        Allow
      </Button>
    </>
  );
}
