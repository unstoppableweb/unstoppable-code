'use client';

import { useState, type JSX, type ReactNode } from 'react';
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
import {
  ADD_COMPUTER_ROW_LABEL,
  HOSTED_CONTROLLER_LIMITS,
  PAIR_DEVICE_LABEL,
  deviceKindLabel,
  isRemoteControllerLive,
  remoteHostStatus,
  type RemoteControlHostConnection,
} from './remote-control-display';

/** A computer this device has paired with and can control. */
export interface RemoteControlHostRow {
  readonly deviceId: string;
  readonly name: string;
  readonly platform: DevicePlatform;
  readonly online: boolean;
  readonly connection: RemoteControlHostConnection;
  readonly error: string | null;
}

/** A live session a hosted agents root opened through a delegation. */
export interface RemoteControlHostedSessionRow {
  readonly deviceId: string;
  /** ISO timestamp. */
  readonly expiresAt: string;
}

/** A device paired to control this computer. */
export interface RemoteControlControllerRow {
  readonly deviceId: string;
  readonly name: string;
  /** The relay-authenticated controller kind the pairing is held to. */
  readonly kind: DeviceKind;
  /** ISO timestamp. */
  readonly pairedAt: string;
  /** Whether it is controlling this computer right now. */
  readonly connected: boolean;
  /**
   * Live delegated sessions of a hosted agents root. They count as the
   * root's own live state: the row shows Connected while any is open.
   */
  readonly hostedSessions: readonly RemoteControlHostedSessionRow[];
}

/** Which pairing a removal ends. */
export interface RemoteControlDeviceTarget {
  readonly deviceId: string;
  readonly role: 'host' | 'controller';
}

/** A failed row action, for the host's own error presentation. */
export interface RemoteControlActionFailure {
  readonly cause: unknown;
  /** Our sentence for the action, used when the cause has none of its own. */
  readonly fallback: string;
}

/** A failure as the removal confirmation shows it. */
export interface RemoteControlFailureText {
  readonly message: string;
  /** The raw reason, copied on request and never rendered. */
  readonly details?: string;
  /** The host already recorded the failure, so the dialog links to it. */
  readonly recorded?: true;
}

/**
 * The devices that can control this computer, for a host that accepts
 * incoming control. A host that never does (a browser) leaves it out, and
 * the section is not drawn.
 */
export interface RemoteControlIncomingDevices {
  readonly controllers: readonly RemoteControlControllerRow[];
  /** Opens pairing so another device can control this computer. */
  readonly pairDevice: () => void;
}

/**
 * What the device lists need from their host. Every action resolves once the
 * host has applied the new state; the lists re-render from the new rows.
 */
export interface RemoteControlDevicesPorts {
  readonly openHost: (deviceId: string) => Promise<void>;
  readonly removeDevice: (target: RemoteControlDeviceTarget) => Promise<void>;
  /** Opens the flow that pairs this device with a computer to control. */
  readonly connectComputer: () => void;
  /** Clears (null) or reports a failed row action on the host's page. */
  readonly reportActionFailure: (
    failure: RemoteControlActionFailure | null,
  ) => void;
  /** The confirmation's inline error for a failed removal; null shows none. */
  readonly describeRemovalFailure: (
    cause: unknown,
    fallback: string,
  ) => RemoteControlFailureText | null;
}

export interface RemoteControlDevicesProps {
  readonly hosts: readonly RemoteControlHostRow[];
  /** Absent where this device can't be controlled; the section is hidden. */
  readonly incoming?: RemoteControlIncomingDevices;
  readonly ports: RemoteControlDevicesPorts;
  /** Prefix for the lists' test ids (`<prefix>-hosts`, `-controllers`, ...). */
  readonly testIdPrefix: string;
  /** The host's own rows (its switches), in the leading "Access" section. */
  readonly children?: ReactNode;
}

type PendingRemoval =
  | { readonly role: 'host'; readonly device: RemoteControlHostRow }
  | {
      readonly role: 'controller';
      readonly device: RemoteControlControllerRow;
    };

/**
 * The confirmation button repeats the title's verb and names the device's
 * kind (docs/ux-writing/confirmations.md); a computer you control is always
 * a computer.
 */
function removeConfirmLabel(removal: PendingRemoval): string {
  if (removal.role === 'host') return 'Remove computer';
  return `Remove ${deviceKindLabel(removal.device.kind).toLowerCase()}`;
}

/** Each kind of device's mark, at the one size of a row's mark column. */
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

/**
 * Remote Control in three sections, each a box of its own: "Access" with the
 * host's own rows (its switches), "Devices that can control this computer"
 * with the paired devices and a Pair a device row under them, then
 * "Computers you can control" with those computers and an Add a computer
 * row. Each device is a row with its mark, its state in words, and Remove;
 * removing either kind of pairing asks first. An empty list is its add row.
 */
export function RemoteControlDevices({
  hosts,
  incoming,
  ports,
  testIdPrefix,
  children,
}: RemoteControlDevicesProps): JSX.Element {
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
              return (
                <SettingsListItemRow
                  key={controller.deviceId}
                  dataTestId={`${testIdPrefix}-controller-${controller.deviceId}`}
                  label={
                    <SettingsMarkLabel
                      mark={deviceKindMark(controller.kind)}
                      title={controller.name}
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
                  removeLabel={`Remove ${controller.name}`}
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
                  title={host.name}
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
              removeLabel={`Remove ${host.name}`}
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
          title={`Remove ${pendingRemoval.device.name}?`}
          message={
            pendingRemoval.role === 'host'
              ? `You won't be able to open ${pendingRemoval.device.name} from here until you pair it again.`
              : `${pendingRemoval.device.name} won't be able to control this computer, and control ends now if it's connected. It needs your approval to pair again.`
          }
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
