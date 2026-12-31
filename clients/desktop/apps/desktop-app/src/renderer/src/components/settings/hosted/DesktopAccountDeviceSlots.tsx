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

/**
 * This computer's rows on the hosted Account, Public profile and Billing
 * pages: the cloud sign-in ("Switch account"), the Personal projects switch
 * and "When a usage limit is reached". The shared pages place them among the
 * account's rows through these slots. While a shared page is not showing
 * (signed out, loading, failed), the page's "On this computer" region shows
 * the first two on their own instead; {@link useDeviceRowInHostedPage} tells
 * it which. The usage limit row has no such fallback: Billing needs an
 * account.
 */

type HostedDeviceRow = 'account' | 'profile';

interface DeviceRowPlacementState {
  /** How many mounted shared pages hold each row. */
  readonly holders: Readonly<Record<HostedDeviceRow, number>>;
}

const useDeviceRowPlacementStore = create<DeviceRowPlacementState>(() => ({
  holders: { account: 0, profile: 0 },
}));

function useHoldDeviceRow(row: HostedDeviceRow): void {
  // Before paint, so the region's own copy never shows beside this one.
  useLayoutEffect(() => {
    const change = (delta: 1 | -1): void =>
      useDeviceRowPlacementStore.setState((state) => ({
        holders: { ...state.holders, [row]: state.holders[row] + delta },
      }));
    change(1);
    return (): void => change(-1);
  }, [row]);
}

/**
 * True while a shared page shows this computer's row for that page, so the
 * "On this computer" region does not show it a second time.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with the rows it places
export function useDeviceRowInHostedPage(row: HostedDeviceRow): boolean {
  return useDeviceRowPlacementStore((state) => state.holders[row] > 0);
}

/** Under the Account page's profile header: this computer's sign-in. */
function DesktopSwitchAccountRow(): JSX.Element {
  useHoldDeviceRow('account');
  return (
    // Named like the region it replaces, so callers that wait for this
    // computer's account rows find them in either place.
    <div data-testid="account-device-settings-account">
      <CanopyCloudAccountSection presentation="switch-account" underProfile />
    </div>
  );
}

/** The row's line while nothing about it failed and no count is shown. */
const PERSONAL_PROJECTS_LINE =
  'Show your Personal projects on the web. Only you can see them.';

interface DesktopPersonalProjectsSwitchProps {
  /** Removes the list from the web; resolves `false` when that failed. */
  readonly removeFromWeb: () => Promise<boolean>;
  /** Why the last removal failed, or `null`. */
  readonly removeFailure: PersonalProjectsRowSlotProps['removeFailure'];
  /** Projects the web is known to hold, when the page read them. */
  readonly shownCount?: number | null;
  /** Places the row on the page that shows it. */
  readonly renderFrame: (row: JSX.Element) => JSX.Element;
}

/**
 * This computer's Personal projects switch, wherever Public profile shows
 * it: among the shared page's rows, or on its own while that page failed.
 * Turning it off also removes the list from the web, every time: a count the
 * page holds is what one read found a while ago (or nothing, when that read
 * failed), never a reason to leave a list there. A removal that failed is
 * the row's subtitle, with Try again beside its switch.
 */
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
      // What the web holds, whichever way the switch is: off, with a list
      // still there (the removal failed, or another computer shares it), must
      // not read as nothing shown.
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

/** Public profile's Personal projects row, among the shared page's rows. */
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

/**
 * Billing's "When a usage limit is reached": a preference of this computer
 * (CAN-6860), shown once its stored value is read.
 */
function DesktopUsageLimitRow(): JSX.Element | null {
  const [stored, setStored] = useState<{
    /** The stored choice, or `unread` when the preferences did not load. */
    readonly value:
      | { readonly mode: AiCreditsRoutingMode | undefined }
      | 'unread';
    /** Counts the reads: each one is a row of its own. */
    readonly read: number;
  } | null>(null);
  // Bumped by Try again so the preferences are read again.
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
        // Preferences that did not load answer with defaults: not a stored
        // choice, so not shown as one.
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
  // The row copies the stored value once. Settings keeps this page while
  // another is shown and reads again when it comes back: keyed by the read,
  // the row starts from what that read found, as it did when the page was
  // mounted again.
  return <UsageLimitRoutingRow key={stored.read} stored={stored.value.mode} />;
}

const DESKTOP_ACCOUNT_DEVICE_SLOTS: AccountDeviceSlots = {
  SwitchAccountRow: DesktopSwitchAccountRow,
  PersonalProjectsRow: DesktopPersonalProjectsRow,
  UsageLimitRow: DesktopUsageLimitRow,
};

/**
 * Supplies this computer's rows to the hosted account pages. Mounted around
 * them in the hosted content chunk, so the rows load with hosted pages
 * rather than with the overlay.
 */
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
