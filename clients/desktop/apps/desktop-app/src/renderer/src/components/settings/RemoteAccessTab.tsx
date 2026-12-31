import { useMemo, useState, type JSX, type ReactNode } from 'react';
import { useShallow } from 'zustand/shallow';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Notice,
  NoticeButton,
  REMOTE_UPDATES_SWITCH_LABEL,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { MacbookIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  RemoteControlDevices,
  type RemoteControlDevicesPorts,
  type RemoteControlFailureText,
  type RemoteControlIncomingDevices,
} from '@canopy/ui-app/remote-control';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import { useRemoteWebPreviewEnabled } from '@/hooks/useRemoteWebPreviewEnabled';
import { ALLOW_INCOMING_LABEL } from '@/components/remote-access/remote-access-copy';
import { useNavigationStore } from '@/stores/navigationStore';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import {
  inlineFailure,
  inlineFailureText,
  type InlineFailure,
} from '@/lib/inline-app-error';
import { ComputerNameRow } from './ComputerNameRow';
import { SettingsPage, SettingsLoading, SettingsRow } from './SettingsLayout';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';

const ALLOW_INCOMING_HELPER =
  'Paired devices get full access, including running commands.';
const ALLOW_UPDATES_HELPER =
  'It restarts once nothing is running, and you can cancel here.';
const TURN_OFF_MESSAGE =
  "Paired devices disconnect now and can't reconnect until you turn it back on. Their pairings are kept.";
const INVENTORY_SYNC_LABEL = 'Sync lists to the web';
const INVENTORY_SYNC_HELPER =
  "Show this computer's plugin, MCP server and pipeline lists on the web.";
const INVENTORY_SYNC_PAUSED =
  "Paused while your other devices can't control this computer.";
const INVENTORY_SYNC_TURN_OFF_MESSAGE =
  "This computer's synced plugin, MCP server and pipeline lists are removed from the web. Turn it back on to sync them again.";
const WEB_PREVIEW_LABEL =
  "Let paired computers and phones open this computer's local web servers (localhost)";
const WEB_PREVIEW_HELPER =
  'Off by default. When on, a paired computer or phone can open sites this computer serves on localhost, such as a dev server, in its own preview. Other addresses on your network stay out of reach, and servers this app runs for itself are never shared.';
const WEB_PREVIEW_UNREAD_TITLE = "Couldn't read your saved web preview choice";
const WEB_PREVIEW_UNREAD_MESSAGE =
  'Web preview is off for now, but an earlier choice to allow it may come back after a restart. Turn it off to save that.';
const INVENTORY_DELETE_FAILED =
  "Couldn't remove this computer's lists from the web yet. It tries again later, or after you log in again.";

export function RemoteAccessTab(): JSX.Element {
  const {
    hydrated,
    state,
    setAllowIncoming,
    setAllowRemoteUpdates,
    setAllowWebPreview,
    setInventorySyncEnabled,
    openMachine,
    forgetDevice,
    openPairDialog,
  } = useRemoteControlStore(
    useShallow((store) => ({
      hydrated: store.hydrated,
      state: store.state,
      setAllowIncoming: store.setAllowIncoming,
      setAllowRemoteUpdates: store.setAllowRemoteUpdates,
      setAllowWebPreview: store.setAllowWebPreview,
      setInventorySyncEnabled: store.setInventorySyncEnabled,
      openMachine: store.openMachine,
      forgetDevice: store.forgetDevice,
      openPairDialog: store.openPairDialog,
    })),
  );
  const openRemoteControl = useNavigationStore(
    (store) => store.openRemoteControlDialog,
  );
  const [savingAllow, setSavingAllow] = useState(false);
  const [savingUpdates, setSavingUpdates] = useState(false);
  const [savingWebPreview, setSavingWebPreview] = useState(false);
  const webPreviewEnabled = useRemoteWebPreviewEnabled();
  const [savingInventorySync, setSavingInventorySync] = useState(false);
  const [confirmingTurnOff, setConfirmingTurnOff] = useState(false);
  const [confirmingInventoryOff, setConfirmingInventoryOff] = useState(false);
  const [error, setError] = useState<InlineFailure | null>(null);
  const devicePorts = useMemo<RemoteControlDevicesPorts>(
    () => ({
      openHost: openMachine,
      removeDevice: forgetDevice,
      connectComputer: openPairDialog,
      reportActionFailure: (failure): void => {
        if (failure === null) {
          setError(null);
          return;
        }
        const appError = toAppError(resolveClientAppError(failure.cause));
        if (appError) setError(inlineFailure(appError, failure.fallback));
      },
      describeRemovalFailure: (
        cause,
        fallback,
      ): RemoteControlFailureText | null => {
        const appError = toAppError(resolveClientAppError(cause));
        if (!appError) return null;
        const failure = inlineFailure(appError, fallback);
        const message = inlineFailureText(failure);
        if (message === null) return null;
        return {
          message,
          ...(failure.details === undefined
            ? {}
            : { details: failure.details }),
          ...(appError.recordedBy === undefined
            ? {}
            : { recorded: true as const }),
        };
      },
    }),
    [openMachine, forgetDevice, openPairDialog],
  );
  const incoming = useMemo<RemoteControlIncomingDevices>(
    () => ({
      controllers: state.controllers,
      pairDevice: openRemoteControl,
    }),
    [state.controllers, openRemoteControl],
  );

  const page = (children: ReactNode, titleHidden = false): JSX.Element => (
    <SettingsPage
      title={REMOTE_CONTROL_LABEL}
      titleHidden={titleHidden}
      dataTestId="settings-tab-remote-access"
    >
      {children}
    </SettingsPage>
  );

  if (!hydrated) {
    return page(<SettingsLoading variant="spinner" />);
  }

  const saveAllow = (next: boolean): Promise<void> => {
    setSavingAllow(true);
    setError(null);
    return setAllowIncoming(next)
      .catch((cause: unknown) => {
        const appError = toAppError(resolveClientAppError(cause));
        if (appError)
          setError(inlineFailure(appError, "Couldn't save the setting."));
      })
      .finally(() => setSavingAllow(false));
  };

  const toggleRemoteUpdates = (next: boolean): void => {
    setSavingUpdates(true);
    setError(null);
    void setAllowRemoteUpdates(next)
      .catch((cause: unknown) => {
        const appError = toAppError(resolveClientAppError(cause));
        if (appError)
          setError(inlineFailure(appError, "Couldn't save the setting."));
      })
      .finally(() => setSavingUpdates(false));
  };

  const toggleWebPreview = (next: boolean): void => {
    setSavingWebPreview(true);
    setError(null);
    void setAllowWebPreview(next)
      .catch((cause: unknown) => {
        const appError = toAppError(resolveClientAppError(cause));
        if (appError)
          setError(inlineFailure(appError, "Couldn't save the setting."));
      })
      .finally(() => setSavingWebPreview(false));
  };

  const saveInventorySync = (next: boolean): Promise<void> => {
    setSavingInventorySync(true);
    setError(null);
    return setInventorySyncEnabled(next)
      .catch((cause: unknown) => {
        const appError = toAppError(resolveClientAppError(cause));
        if (appError)
          setError(inlineFailure(appError, "Couldn't save the setting."));
      })
      .finally(() => setSavingInventorySync(false));
  };

  const toggleInventorySync = (next: boolean): void => {
    if (next) {
      void saveInventorySync(true);
      return;
    }
    setConfirmingInventoryOff(true);
  };

  const inventorySyncEnabled = state.inventorySyncEnabled ?? true;

  const toggleAllow = (next: boolean): void => {
    if (next) {
      void saveAllow(true);
      return;
    }
    setConfirmingTurnOff(true);
  };

  const unreadNotice =
    state.webPreviewChoiceUnread === true ? (
      <Notice
        intent="attention"
        title={WEB_PREVIEW_UNREAD_TITLE}
        data-testid="settings-remote-access-web-preview-unread"
        actions={
          <NoticeButton
            variant="primary"
            data-testid="settings-remote-access-web-preview-turn-off"
            disabled={savingWebPreview}
            onClick={() => toggleWebPreview(false)}
          >
            Turn off
          </NoticeButton>
        }
      >
        {WEB_PREVIEW_UNREAD_MESSAGE}
      </Notice>
    ) : null;

  if (!state.signedIn) {
    return page(
      <>
        {unreadNotice}
        <DesktopErrorBanner
          errorSource="settings-remote-access-error"
          className=""
          error={error?.error}
          {...(error?.details === undefined ? {} : { details: error.details })}
          testId="settings-remote-access-error"
        />
        <EmptyState
          testId="settings-remote-access-signed-out"
          art={MacbookIcon}
          title="Log in to pair devices"
          subtitle="Every device you pair must be signed in to the same account."
          action={
            <Button
              variant="secondary"
              size="compact"
              onClick={() => openCloudAccountSettings()}
            >
              Open account settings
            </Button>
          }
        />
      </>,
      true,
    );
  }

  return page(
    <>
      {state.relayStatus === 'unavailable' ? (
        <Notice
          intent="attention"
          title="Can't reach the connection service"
          data-testid="settings-remote-access-unavailable"
        >
          Paired devices can't connect until it's back. Retrying automatically.
        </Notice>
      ) : null}
      <DesktopErrorBanner
        errorSource="settings-remote-access-error"
        className=""
        error={error?.error}
        {...(error?.details === undefined ? {} : { details: error.details })}
        testId="settings-remote-access-error"
      />
      {state.inventoryDeleteStatus === 'failed' ? (
        <DesktopErrorBanner
          errorSource="settings-remote-access-inventory-delete-error"
          className=""
          error={INVENTORY_DELETE_FAILED}
          testId="settings-remote-access-inventory-delete-error"
        />
      ) : null}

      {unreadNotice}
      <RemoteControlDevices
        hosts={state.hosts}
        incoming={incoming}
        ports={devicePorts}
        testIdPrefix="settings-remote-access"
      >
        {state.computerName ? (
          <ComputerNameRow name={state.computerName} />
        ) : null}
        <SettingsRow
          label={ALLOW_INCOMING_LABEL}
          description={ALLOW_INCOMING_HELPER}
          htmlFor="settings-remote-access-allow-incoming"
          dataTestId="settings-remote-access-allow-row"
          control={
            <ToggleSwitch
              id="settings-remote-access-allow-incoming"
              checked={state.allowIncoming}
              label={ALLOW_INCOMING_LABEL}
              dataTestId="settings-remote-access-allow-incoming"
              disabled={savingAllow}
              onChange={toggleAllow}
            />
          }
        />
        <SettingsRow
          label={REMOTE_UPDATES_SWITCH_LABEL}
          description={ALLOW_UPDATES_HELPER}
          htmlFor="settings-remote-access-allow-updates"
          dataTestId="settings-remote-access-allow-updates-row"
          control={
            <ToggleSwitch
              id="settings-remote-access-allow-updates"
              checked={state.allowIncoming && state.allowRemoteUpdates}
              label={REMOTE_UPDATES_SWITCH_LABEL}
              dataTestId="settings-remote-access-allow-updates"
              disabled={savingUpdates || !state.allowIncoming}
              onChange={toggleRemoteUpdates}
            />
          }
        />
        {webPreviewEnabled ? (
          <SettingsRow
            label={WEB_PREVIEW_LABEL}
            description={WEB_PREVIEW_HELPER}
            htmlFor="settings-remote-access-allow-web-preview"
            dataTestId="settings-remote-access-allow-web-preview-row"
            control={
              <ToggleSwitch
                id="settings-remote-access-allow-web-preview"
                checked={state.allowIncoming && state.allowWebPreview}
                label={WEB_PREVIEW_LABEL}
                dataTestId="settings-remote-access-allow-web-preview"
                disabled={savingWebPreview || !state.allowIncoming}
                onChange={toggleWebPreview}
              />
            }
          />
        ) : null}
        <SettingsRow
          label={INVENTORY_SYNC_LABEL}
          description={
            !state.allowIncoming && inventorySyncEnabled
              ? INVENTORY_SYNC_PAUSED
              : INVENTORY_SYNC_HELPER
          }
          htmlFor="settings-remote-access-inventory-sync"
          dataTestId="settings-remote-access-inventory-sync-row"
          control={
            <ToggleSwitch
              id="settings-remote-access-inventory-sync"
              checked={inventorySyncEnabled}
              label={INVENTORY_SYNC_LABEL}
              dataTestId="settings-remote-access-inventory-sync"
              disabled={
                savingInventorySync ||
                (!state.allowIncoming && !inventorySyncEnabled)
              }
              onChange={toggleInventorySync}
            />
          }
        />
      </RemoteControlDevices>

      {confirmingTurnOff ? (
        <ConfirmDialog
          title={`Turn off ${REMOTE_CONTROL_LABEL}?`}
          message={TURN_OFF_MESSAGE}
          confirmLabel="Turn off"
          busyLabel="Turning off…"
          busy={savingAllow}
          destructive
          onConfirm={() => {
            void saveAllow(false).finally(() => setConfirmingTurnOff(false));
          }}
          onCancel={() => setConfirmingTurnOff(false)}
          confirmTestId="settings-remote-access-turn-off-confirm"
          dataTestId="settings-remote-access-turn-off-dialog"
        />
      ) : null}
      {confirmingInventoryOff ? (
        <ConfirmDialog
          title="Stop syncing lists to the web?"
          message={INVENTORY_SYNC_TURN_OFF_MESSAGE}
          confirmLabel="Turn off"
          busyLabel="Turning off…"
          busy={savingInventorySync}
          destructive
          onConfirm={() => {
            void saveInventorySync(false).finally(() =>
              setConfirmingInventoryOff(false),
            );
          }}
          onCancel={() => setConfirmingInventoryOff(false)}
          confirmTestId="settings-remote-access-inventory-sync-off-confirm"
          dataTestId="settings-remote-access-inventory-sync-off-dialog"
        />
      ) : null}
    </>,
  );
}
