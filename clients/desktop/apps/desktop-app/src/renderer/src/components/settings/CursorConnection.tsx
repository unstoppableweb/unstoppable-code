import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { registerCursorSettingsAction } from '@/lib/cursor-settings-actions';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useEffect, useRef, type JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import type { HarnessSetupClient } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  CursorConnectionRow,
  useCursorConnection,
} from '@canopy/ui-app/harness-setup';
import type {
  HarnessCursorAccountIntent,
  HarnessCursorStatus,
} from '@canopy/protocol/remote-control/harness-setup';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { DesktopHarnessSetupHost } from './DesktopHarnessSetupHost';
import { LabsBadge } from '@canopy/ui-shared/components';

interface CursorConnectionProps {
  /** Cursor is still a Labs feature: its name takes the Labs badge. */
  readonly preview?: boolean;
  /**
   * The status the Providers page read to place this row. The row starts on
   * it, so it never opens empty and then fills in (Daniil, 2026-11-26).
   */
  readonly hostStatus?: HarnessCursorStatus;
}

/**
 * The shared Cursor row (`@canopy/ui-app/harness-setup`) with the desktop's
 * own additions: the plan from the account-usage read, App Advisor's
 * `cursor.connection` action and the UI state report. The row is its name
 * over one line of state and nothing under it (Daniil, 2026-11-26).
 * One provider row inside the caller's group, on Settings, Providers;
 * nothing while Cursor is unsupported on this computer.
 */
export function CursorConnection({
  preview = false,
  hostStatus,
}: CursorConnectionProps = {}): JSX.Element | null {
  const client = useOptionalCanopyClient()?.harnessSetup?.cursor;
  if (!client) return null;
  return (
    <DesktopHarnessSetupHost>
      <DesktopCursorConnection
        client={client}
        preview={preview}
        hostStatus={hostStatus}
      />
    </DesktopHarnessSetupHost>
  );
}

function DesktopCursorConnection({
  client,
  preview,
  hostStatus,
}: {
  readonly client: HarnessSetupClient['cursor'];
  readonly preview: boolean;
  readonly hostStatus: HarnessCursorStatus | undefined;
}): JSX.Element | null {
  // The subscription comes from the account-usage read the Usage page shares;
  // it is the same source the peer tiles' plan line draws on.
  const usageSummary = useObservabilityStore(
    useShallow((state) =>
      state.usage.providers.find((entry) => entry.provider === 'cursor'),
    ),
  );
  const initializeUsage = useObservabilityStore((state) => state.initialize);
  const refreshUsage = useObservabilityStore(
    (state) => state.refreshProviderUsageDetails,
  );
  const refreshingPlan = useObservabilityStore((state) =>
    state.refreshingProviders.has('cursor'),
  );
  // A new sign-in changes the account and its plan; the usage read is the
  // only thing that knows the plan, and nothing else re-runs it.
  const state = useCursorConnection(client, {
    ...(hostStatus ? { hostStatus } : {}),
    onAccountChanged: (): void => {
      void refreshUsage('cursor').catch((cause: unknown) => {
        reportClientAppError(cause);
      });
    },
  });
  const { status, account, accountUnavailable, busy, connected, inProgress } =
    state;
  const supported = status?.supported ?? false;
  useEffect(() => {
    if (supported)
      void initializeUsage().catch((cause: unknown) => {
        reportClientAppError(cause);
      });
  }, [supported, initializeUsage]);
  // Only a plan read for the signed-in account is shown: the read must name
  // the same address the CLI reports (when both are known), and a refresh in
  // flight hides the line so a previous account's tier is never attributed to
  // a new sign-in, even briefly or after a failed refresh. An `unsupported`
  // read still describes this account (Cursor provided no usage details, not
  // no plan), so it keeps the tier.
  const plan =
    connected &&
    !inProgress &&
    !refreshingPlan &&
    account &&
    usageSummary?.authState === 'authenticated' &&
    (!usageSummary.errorInfo ||
      usageSummary.errorInfo.kind === 'unsupported') &&
    (!usageSummary.accountEmail ||
      !account.email ||
      usageSummary.accountEmail === account.email)
      ? usageSummary.subscriptionLabel
      : undefined;
  useCurrentUiStateReporter('settings.cursor', {
    loaded: status !== null,
    supported: status?.supported ?? false,
    enabled: status?.enabled ?? false,
    installed: status?.installed ?? false,
    busy,
    phase: status?.phase ?? 'idle',
    // Only the account identity, never credentials; absent until probed.
    ...(connected && account !== undefined
      ? { signedIn: account !== null, account: account?.email ?? '' }
      : {}),
    errorVisible: state.failure !== null,
  });
  const actionHandler = useRef<(operation: string) => boolean>(() => false);
  actionHandler.current = (operation): boolean => {
    if (!status?.supported) return false;
    if (operation === 'cancel') {
      if (!inProgress) return false;
      state.cancel();
      return true;
    }
    if (state.isActive()) return false;
    if (operation === 'connect') {
      if (!connected) void state.connect();
      return true;
    }
    if (operation === 'disconnect') {
      if (status.enabled) void state.disconnect();
      return true;
    }
    if (operation === 'change-account' || operation === 'sign-in') {
      // Refuse rather than guess: the row has not established whether there
      // is a session to sign out.
      if (!connected || accountUnavailable || account === undefined)
        return false;
      // The caller names which one it wants, and a mismatch is refused — a
      // dispatched `sign-in` must never sign the shared credential store out.
      const intent: HarnessCursorAccountIntent =
        operation === 'sign-in' ? 'sign-in' : 'change';
      if ((intent === 'sign-in') !== (account === null)) return false;
      void state.changeAccount(intent);
      return true;
    }
    return false;
  };
  // Register once the first status has loaded; progress ticks must not churn
  // the App Advisor registration.
  const loaded = status !== null;
  useEffect(() => {
    if (!loaded) return;
    return registerCursorSettingsAction('cursor.connection', (operation) =>
      actionHandler.current(operation),
    );
  }, [loaded]);
  if (!status?.supported) return null;
  return (
    <CursorConnectionRow
      state={state}
      {...(plan ? { plan } : {})}
      {...(preview
        ? {
            titleBadge: (
              <LabsBadge data-testid="settings-provider-labs-badge" />
            ),
          }
        : {})}
    />
  );
}
