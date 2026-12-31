import type { JSX } from 'react';
import type { HarnessSetupClient } from '@canopy/app-core';
import type { HarnessAntigravityRuntimeStatus } from '@canopy/protocol/remote-control/harness-setup';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  AntigravityConnectionRow,
  useAntigravityRuntime,
} from '@canopy/ui-app/harness-setup';
import { useAntigravityConnection } from '@/hooks/useAntigravityConnection';
import { recordAntigravityInstall } from '@/lib/antigravity-settings';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { DesktopHarnessSetupHost } from './DesktopHarnessSetupHost';
import { LabsBadge } from '@canopy/ui-shared/components';

interface GoogleSubscriptionConnectionProps {
  /** Antigravity is still a Labs feature: its name takes the Labs badge. */
  readonly preview?: boolean;
  /**
   * What the Providers page read to place this row: the CLI's status and
   * whether the person withdrew this app's access. The row starts on them,
   * so it never opens on "Updating…" and then changes its line (Daniil,
   * 2026-11-26). The page reads the CLI's status for it, once: the row then
   * never reads it itself, as that read can hash the executable. The
   * setting the row still reads again.
   */
  readonly initial?: {
    readonly runtime: HarnessAntigravityRuntimeStatus | null;
    readonly disconnected: boolean;
  };
}

/**
 * The shared Antigravity row (`@canopy/ui-app/harness-setup`) with the
 * desktop's connection setting (`googleSubscriptionDisconnected`) and model
 * catalog. The managed CLI line comes from the shared row. One provider row
 * inside the caller's group on Settings, Providers.
 */
export function GoogleSubscriptionConnection({
  preview = false,
  initial,
}: GoogleSubscriptionConnectionProps = {}): JSX.Element | null {
  const client = useOptionalCanopyClient()?.harnessSetup?.antigravity;
  if (!client) return null;
  return (
    <DesktopHarnessSetupHost>
      <DesktopGoogleSubscriptionConnection
        client={client}
        preview={preview}
        initial={initial}
      />
    </DesktopHarnessSetupHost>
  );
}

function DesktopGoogleSubscriptionConnection({
  client,
  preview,
  initial,
}: {
  readonly client: HarnessSetupClient['antigravity'];
  readonly preview: boolean;
  readonly initial: GoogleSubscriptionConnectionProps['initial'];
}): JSX.Element {
  const {
    connected,
    signInUnknown,
    disconnected,
    busy,
    loading,
    refresh,
    changeConnection,
    signIn,
    setSignIn,
    error,
    refreshWarning,
  } = useAntigravityConnection(initial?.disconnected);
  const failure = error ?? refreshWarning;
  const runtime = useAntigravityRuntime(client, {
    onInstalled: (connectAfterInstall, status) => {
      recordAntigravityInstall(status);
      return refresh(connectAfterInstall);
    },
    ...(initial ? { hostStatus: initial.runtime } : {}),
  });
  return (
    <AntigravityConnectionRow
      runtime={runtime}
      connected={connected}
      signInUnknown={signInUnknown}
      disconnected={disconnected}
      busy={busy || loading}
      onDisconnect={(): void => {
        void changeConnection(true);
      }}
      onReconnect={(): void => {
        void changeConnection(false);
      }}
      onRefresh={(): void => {
        void refresh();
      }}
      signInOpen={signIn}
      onSignInOpenChange={setSignIn}
      error={
        failure ? (
          <DesktopErrorBanner
            errorSource="google-subscription-connection"
            error={failure.error}
          />
        ) : undefined
      }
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
