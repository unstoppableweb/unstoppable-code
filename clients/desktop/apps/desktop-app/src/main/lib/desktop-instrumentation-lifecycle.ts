import {
  initializePostHogMain,
  suspendPostHogMain,
} from '@canopy/desktop-instrumentation/electron/main';
import { getPostHogEmailDomain } from '@canopy/desktop-instrumentation/posthog-account';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { getObservabilityService } from '../observability';
import {
  getPostHogInstallLaunch,
  getStablePostHogAnonymousKey,
} from './anonymous-id';
import {
  loadCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from './canopy-cloud-account-store';
import { getUsageDataPolicy } from './usage-data-policy';
import { installPostHogMainLifecycle } from './usage-data-policy-host';

interface DesktopInstrumentationLifecycleDeps {
  isRunningUnderArm64Translation: () => boolean;
  broadcastEmailDomain: (domain: string | null) => void;
}

export function getInstrumentationAccountEmail(
  account: CanopyCloudAccountEntry | null,
): string | undefined {
  return isGuestAccount(account) ? undefined : account?.account?.email;
}

/**
 * The main PostHog client follows the effective usage-data policy (see
 * `installPostHogMainLifecycle`): it starts once the policy settles on the
 * selected context and while Usage analytics or Error reports is on.
 */
export function startDesktopInstrumentation({
  isRunningUnderArm64Translation,
  broadcastEmailDomain,
}: DesktopInstrumentationLifecycleDeps): void {
  installPostHogMainLifecycle(
    getUsageDataPolicy(),
    suspendPostHogMain,
    () =>
      void initializePostHogMain(
        getStablePostHogAnonymousKey,
        {
          getSnapshot: async (): Promise<string | null> =>
            getPostHogEmailDomain(
              getInstrumentationAccountEmail(await loadCanopyCloudAccount()),
            ),
          onSnapshotChanged: (listener): (() => void) =>
            subscribeCanopyCloudAccountChanges((account): void => {
              const domain = getPostHogEmailDomain(
                getInstrumentationAccountEmail(account),
              );
              listener(domain);
              broadcastEmailDomain(domain);
            }),
        },
        getPostHogInstallLaunch,
        () => ({
          osVersion: process.getSystemVersion(),
          cpuArchitecture: isRunningUnderArm64Translation()
            ? 'arm64'
            : process.arch,
        }),
      ).then((result) => {
        if (!result.enabled && result.reason && result.reason !== 'disabled') {
          getObservabilityService().recordAppDiagnostic({
            version: 1,
            timestamp: new Date().toISOString(),
            kind: 'desktop_instrumentation_init_failed',
            reason: `posthog: ${result.reason}`,
          });
        }
      }),
  );
}
