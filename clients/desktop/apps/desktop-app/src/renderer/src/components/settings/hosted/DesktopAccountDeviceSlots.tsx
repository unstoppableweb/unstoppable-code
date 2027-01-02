import {
  useEffect,
  useLayoutEffect,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { create } from 'zustand';
import type { AiCreditsRoutingMode } from '@canopy/desktop-shared/types';
import {
  AccountDeviceSlotsProvider,
  type AccountDeviceSlots,
  type PersonalProjectsRowSlotProps,
} from '@canopy/ui-app/settings/account/account-device-slots';
import { personalCatalogCountLabel } from '@canopy/ui-app/settings/account/personal-catalog-card';
import {
  SETTINGS_ROW_LOAD_ERROR_COPY,
  settingsRowFailureCopy,
} from '@canopy/ui-app/settings/errors';
import { CanopyCloudAccountSection } from '../CanopyCloudAccountSection';
import { PersonalCatalogRows } from '../PersonalCatalogSettings';
import {
  UsageLimitRoutingRow,
  UsageLimitRoutingUnreadRow,
} from '../UsageLimitRoutingRow';

type HostedDeviceRow = 'account' | 'profile';

interface DeviceRowPlacementState {
  readonly holders: Readonly<Record<HostedDeviceRow, number>>;
}

const useDeviceRowPlacementStore = create<DeviceRowPlacementState>(() => ({
  holders: { account: 0, profile: 0 },
}));

function useHoldDeviceRow(row: HostedDeviceRow): void {
  useLayoutEffect(() => {
    const change = (delta: 1 | -1): void =>
      useDeviceRowPlacementStore.setState((state) => ({
        holders: { ...state.holders, [row]: state.holders[row] + delta },
      }));
    change(1);
    return (): void => change(-1);
  }, [row]);
}

// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with the rows it places
export function useDeviceRowInHostedPage(row: HostedDeviceRow): boolean {
  return useDeviceRowPlacementStore((state) => state.holders[row] > 0);
}

function DesktopSwitchAccountRow(): JSX.Element {
  useHoldDeviceRow('account');
  return (
    <div data-testid="account-device-settings-account">
      <CanopyCloudAccountSection presentation="switch-account" underProfile />
    </div>
  );
}

const PERSONAL_PROJECTS_LINE =
  'Show your Personal projects on the web. Only you can see them.';

interface DesktopPersonalProjectsSwitchProps {
  readonly removeFromWeb: () => Promise<boolean>;
  readonly removeFailure: PersonalProjectsRowSlotProps['removeFailure'];
  readonly shownCount?: number | null;
  readonly renderFrame: (row: JSX.Element) => JSX.Element;
}

export function DesktopPersonalProjectsSwitch({
  removeFromWeb,
  removeFailure,
  shownCount = null,
  renderFrame,
}: DesktopPersonalProjectsSwitchProps): JSX.Element | null {
  return (
    <PersonalCatalogRows
      placement="public-profile"
      label="Personal projects"
      failure={
        removeFailure === null
          ? null
          : {
              message: settingsRowFailureCopy(removeFailure.copy),
              errorSource: 'personal-catalog-remove-error',
              testId: 'personal-catalog-remove-error',
              details: removeFailure.details,
              onRetry: (): void => {
                void removeFromWeb();
              },
            }
      }
      description={() =>
        shownCount !== null && shownCount > 0
          ? `${personalCatalogCountLabel(shownCount)} on the web. Only you can see them.`
          : PERSONAL_PROJECTS_LINE
      }
      onTurnedOff={() => {
        void removeFromWeb();
      }}
      renderFrame={renderFrame}
    />
  );
}

function DesktopPersonalProjectsRow({
  shownCount,
  removeFromWeb,
  removeFailure,
}: PersonalProjectsRowSlotProps): JSX.Element | null {
  useHoldDeviceRow('profile');
  return (
    <DesktopPersonalProjectsSwitch
      shownCount={shownCount}
      removeFromWeb={removeFromWeb}
      removeFailure={removeFailure}
      renderFrame={(row) => (
        <div data-testid="personal-catalog-settings">{row}</div>
      )}
    />
  );
}

function DesktopUsageLimitRow(): JSX.Element | null {
  const [stored, setStored] = useState<{
    readonly value:
      | { readonly mode: AiCreditsRoutingMode | undefined }
      | 'unread';
    readonly read: number;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    let alive = true;
    const store = (
      value: { readonly mode: AiCreditsRoutingMode | undefined } | 'unread',
    ): void => {
      setStored((previous) => ({ value, read: (previous?.read ?? 0) + 1 }));
      setRetrying(false);
    };
    void window.api.loadPreferences().then(
      (prefs) => {
        if (!alive) return;
        store(
          prefs.__error === undefined
            ? { mode: prefs.aiCreditsRoutingMode }
            : 'unread',
        );
      },
      () => {
        if (alive) store('unread');
      },
    );
    return (): void => {
      alive = false;
    };
  }, [attempt]);
  if (stored === null) return null;
  if (stored.value === 'unread') {
    return (
      <UsageLimitRoutingUnreadRow
        failure={{
          message: SETTINGS_ROW_LOAD_ERROR_COPY,
          errorSource: 'settings-usage-limit-routing-load',
          testId: 'settings-usage-limit-routing-load-error',
          retrying,
          onRetry: (): void => {
            setRetrying(true);
            setAttempt((current) => current + 1);
          },
        }}
      />
    );
  }
  return <UsageLimitRoutingRow key={stored.read} stored={stored.value.mode} />;
}

const DESKTOP_ACCOUNT_DEVICE_SLOTS: AccountDeviceSlots = {
  SwitchAccountRow: DesktopSwitchAccountRow,
  PersonalProjectsRow: DesktopPersonalProjectsRow,
  UsageLimitRow: DesktopUsageLimitRow,
};

export function DesktopAccountDeviceSlotsProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <AccountDeviceSlotsProvider slots={DESKTOP_ACCOUNT_DEVICE_SLOTS}>
      {children}
    </AccountDeviceSlotsProvider>
  );
}
