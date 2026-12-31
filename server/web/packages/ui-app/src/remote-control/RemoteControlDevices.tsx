'use client';

import { useId, useState, type JSX, type ReactNode } from 'react';
import type { DeviceKind, DevicePlatform } from '@canopy/protocol/device-relay';
import {
  Button,
  ConfirmDialog,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsMarkLabel,
  SettingsRowsGroup,
  SettingsRowsSection,
} from '@canopy/ui-shared/components';
import {
  Cloud,
  Globe,
  MacbookIcon,
  Smartphone,
} from '@canopy/ui-shared/icons/AppIcons';
import { formatDate } from '@canopy/ui-shared/lib';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  ADD_COMPUTER_ROW_LABEL,
  HOSTED_CONTROLLER_LIMITS,
  PAIR_DEVICE_LABEL,
  deviceKindLabel,
  isRemoteControllerLive,
  remoteHostStatus,
  type RemoteControlHostConnection,
} from './remote-control-display';

export interface RemoteControlHostRow {
  readonly deviceId: string;
  readonly name: string;
  readonly platform: DevicePlatform;
  readonly online: boolean;
  readonly connection: RemoteControlHostConnection;
  readonly error: string | null;
}

export interface RemoteControlHostedSessionRow {
  readonly deviceId: string;
  readonly expiresAt: string;
}

export interface RemoteControlControllerRow {
  readonly deviceId: string;
  readonly name: string;
  readonly kind: DeviceKind;
  readonly pairedAt: string;
  readonly connected: boolean;
  readonly hostedSessions: readonly RemoteControlHostedSessionRow[];
}

export interface RemoteControlDeviceTarget {
  readonly deviceId: string;
  readonly role: 'host' | 'controller';
}

export interface RemoteControlActionFailure {
  readonly cause: unknown;
  readonly fallback: string;
}

export interface RemoteControlFailureText {
  readonly message: string;
  readonly details?: string;
  readonly recorded?: true;
}

export interface RemoteControlIncomingDevices {
  readonly controllers: readonly RemoteControlControllerRow[];
  readonly pairDevice: () => void;
}

export interface RemoteControlDevicesPorts {
  readonly openHost: (deviceId: string) => Promise<void>;
  readonly removeDevice: (target: RemoteControlDeviceTarget) => Promise<void>;
  readonly connectComputer: () => void;
  readonly reportActionFailure: (
    failure: RemoteControlActionFailure | null,
  ) => void;
  readonly describeRemovalFailure: (
    cause: unknown,
    fallback: string,
  ) => RemoteControlFailureText | null;
}

export interface RemoteControlDevicesProps {
  readonly hosts: readonly RemoteControlHostRow[];
  readonly incoming?: RemoteControlIncomingDevices;
  readonly ports: RemoteControlDevicesPorts;
  readonly testIdPrefix: string;
  readonly children?: ReactNode;
}

type PendingRemoval =
  | { readonly role: 'host'; readonly device: RemoteControlHostRow }
  | {
      readonly role: 'controller';
      readonly device: RemoteControlControllerRow;
    };

function removeConfirmLabel(removal: PendingRemoval): string {
  if (removal.role === 'host') return 'Remove computer';
  return `Remove ${deviceKindLabel(removal.device.kind).toLowerCase()}`;
}

function deviceKindMark(kind: DeviceKind): JSX.Element {
  switch (kind) {
    case 'desktop':
      return <MacbookIcon size="md" className="shrink-0" aria-hidden />;
    case 'mobile':
      return <Smartphone size="md" aria-hidden />;
    case 'browser':
      return <Globe size="md" aria-hidden />;
    case 'hosted':
      return <Cloud size="md" aria-hidden />;
  }
}

function hostDescription(host: RemoteControlHostRow): string {
  const status = remoteHostStatus(host);
  return host.connection === 'error' && host.error
    ? `${status.label}. ${host.error}`
    : status.label;
}

function removalMessage(removal: PendingRemoval): JSX.Element {
  const name = <span className={REPLAY_MASK_CLASS}>{removal.device.name}</span>;
  return removal.role === 'host' ? (
    <>You won't be able to open {name} from here until you pair it again.</>
  ) : (
    <>
      {name} won't be able to control this computer, and control ends now if
      it's connected. It needs your approval to pair again.
    </>
  );
}

export function RemoteControlDevices({
  hosts,
  incoming,
  ports,
  testIdPrefix,
  children,
}: RemoteControlDevicesProps): JSX.Element {
  const nameIdPrefix = useId();
  const [busyDevice, setBusyDevice] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(
    null,
  );
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] =
    useState<RemoteControlFailureText | null>(null);

  const openHost = (deviceId: string): void => {
    setBusyDevice(deviceId);
    ports.reportActionFailure(null);
    void ports
      .openHost(deviceId)
      .catch((cause: unknown) => {
        ports.reportActionFailure({
          cause,
          fallback: "Couldn't open that computer.",
        });
      })
      .finally(() => setBusyDevice(null));
  };

  const askToRemove = (removal: PendingRemoval): void => {
    setRemoveError(null);
    setPendingRemoval(removal);
  };

  const confirmRemoval = (): void => {
    if (!pendingRemoval) return;
    setRemoving(true);
    setRemoveError(null);
    void ports
      .removeDevice({
        deviceId: pendingRemoval.device.deviceId,
        role: pendingRemoval.role,
      })
      .then(() => setPendingRemoval(null))
      .catch((cause: unknown) => {
        setRemoveError(
          ports.describeRemovalFailure(
            cause,
            pendingRemoval.role === 'host'
              ? "Couldn't remove the computer."
              : "Couldn't remove the device.",
          ),
        );
      })
      .finally(() => setRemoving(false));
  };

  return (
    <>
      {children ? (
        <SettingsRowsSection
          title="Access"
          dataTestId={`${testIdPrefix}-devices`}
        >
          <SettingsRowsGroup>{children}</SettingsRowsGroup>
        </SettingsRowsSection>
      ) : null}
      {incoming ? (
        <SettingsRowsSection
          title="Devices that can control this computer"
          dataTestId={`${testIdPrefix}-controllers`}
        >
          <SettingsRowsGroup>
            {incoming.controllers.map((controller) => {
              const kind = deviceKindLabel(controller.kind);
              const live = isRemoteControllerLive(controller);
              const nameId = `${nameIdPrefix}-controller-${controller.deviceId}`;
              return (
                <SettingsListItemRow
                  key={controller.deviceId}
                  dataTestId={`${testIdPrefix}-controller-${controller.deviceId}`}
                  label={
                    <SettingsMarkLabel
                      mark={deviceKindMark(controller.kind)}
                      title={
                        <span id={nameId} className={REPLAY_MASK_CLASS}>
                          {controller.name}
                        </span>
                      }
                      subtitle={
                        <>
                          <span className="block">
                            {kind} · Paired {formatDate(controller.pairedAt)}
                            {live ? (
                              <span
                                data-testid={`${testIdPrefix}-controller-connected-${controller.deviceId}`}
                              >
                                {' '}
                                · Connected now
                              </span>
                            ) : null}
                          </span>
                          {controller.kind === 'hosted' ? (
                            <span className="block">
                              {HOSTED_CONTROLLER_LIMITS}
                            </span>
                          ) : null}
                        </>
                      }
                    />
                  }
                  onRemove={() =>
                    askToRemove({ role: 'controller', device: controller })
                  }
                  removeLabelledBy={nameId}
                  removeDisabled={busyDevice === controller.deviceId}
                  removeTestId={`${testIdPrefix}-controller-remove-${controller.deviceId}`}
                />
              );
            })}
            <SettingsAddRow
              label={PAIR_DEVICE_LABEL}
              onClick={incoming.pairDevice}
              data-testid={`${testIdPrefix}-pair-device`}
            />
          </SettingsRowsGroup>
        </SettingsRowsSection>
      ) : null}
      <SettingsRowsSection
        title="Computers you can control"
        dataTestId={`${testIdPrefix}-hosts`}
      >
        <SettingsRowsGroup>
          {hosts.map((host) => (
            <SettingsListItemRow
              key={host.deviceId}
              dataTestId={`${testIdPrefix}-host-${host.deviceId}`}
              label={
                <SettingsMarkLabel
                  mark={deviceKindMark('desktop')}
                  title={
                    <span
                      id={`${nameIdPrefix}-host-${host.deviceId}`}
                      className={REPLAY_MASK_CLASS}
                    >
                      {host.name}
                    </span>
                  }
                  subtitle={hostDescription(host)}
                />
              }
              control={
                <Button
                  size="compact"
                  variant="secondary"
                  disabled={busyDevice === host.deviceId}
                  onClick={() => openHost(host.deviceId)}
                  data-testid={`${testIdPrefix}-host-open-${host.deviceId}`}
                >
                  Open
                </Button>
              }
              onRemove={() => askToRemove({ role: 'host', device: host })}
              removeLabelledBy={`${nameIdPrefix}-host-${host.deviceId}`}
              removeDisabled={busyDevice === host.deviceId}
              removeTestId={`${testIdPrefix}-host-remove-${host.deviceId}`}
            />
          ))}
          <SettingsAddRow
            label={ADD_COMPUTER_ROW_LABEL}
            onClick={ports.connectComputer}
            data-testid={`${testIdPrefix}-add`}
          />
        </SettingsRowsGroup>
      </SettingsRowsSection>

      {pendingRemoval ? (
        <ConfirmDialog
          title={
            <>
              Remove{' '}
              <span className={REPLAY_MASK_CLASS}>
                {pendingRemoval.device.name}
              </span>
              ?
            </>
          }
          message={removalMessage(pendingRemoval)}
          confirmLabel={removeConfirmLabel(pendingRemoval)}
          busyLabel="Removing…"
          busy={removing}
          errorMessage={removeError?.message ?? null}
          {...(removeError?.recorded === true
            ? { errorRecordingDisabled: true as const }
            : { errorSource: 'remote-control-device-remove' })}
          {...(removeError?.details === undefined
            ? {}
            : { errorDetails: removeError.details })}
          destructive
          onConfirm={confirmRemoval}
          onCancel={() => setPendingRemoval(null)}
          confirmTestId={`${testIdPrefix}-remove-confirm`}
          dataTestId={`${testIdPrefix}-remove-dialog`}
        />
      ) : null}
    </>
  );
}
