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
  readonly preview?: boolean;
  readonly hostStatus?: HarnessCursorStatus;
}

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
      if (!connected || accountUnavailable || account === undefined)
        return false;
      const intent: HarnessCursorAccountIntent =
        operation === 'sign-in' ? 'sign-in' : 'change';
      if ((intent === 'sign-in') !== (account === null)) return false;
      void state.changeAccount(intent);
      return true;
    }
    return false;
  };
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
