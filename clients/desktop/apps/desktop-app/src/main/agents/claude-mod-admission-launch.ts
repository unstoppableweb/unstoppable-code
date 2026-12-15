import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  type ClaudeModAdmissionLaunchProvider,
  setClaudeModAdmissionLaunchProvider,
} from '@canopy/desktop-shared/lib/structured-helper-query';
import { resolveClaudeModAdmissionLaunch } from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import type { ClaudeModAdmissionLaunch } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { setClaudeModAdmissionEnabled } from '@canopy/execution-engine/pipelines/config-paths';
import { getFeatureFlagService } from '../feature-flags';

/*
 * Electron main's Claude Mod admission host (CAN-9909, Lane 3 PR 4a). The
 * launch decision moved to `@canopy/desktop-shared/node/claude`; this adapter
 * binds main's feature flag service and the structured-helper launch provider.
 */

let unsubscribeFeatureFlags: (() => void) | undefined;

const helperLaunchProvider: ClaudeModAdmissionLaunchProvider = async (
  request,
): Promise<ClaudeModAdmissionLaunch | undefined> =>
  resolveClaudeModAdmissionLaunch({
    cwd: request.cwd,
    settingSources: request.settingSources,
    plugins: request.plugins,
    ...(request.environment ? { environment: request.environment } : {}),
  });

/** Install the desktop-only flag/environment and structured-helper host ports. */
export function installClaudeModAdmissionHost(): void {
  const featureFlags = getFeatureFlagService();
  const flagKey = CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key;
  if (!unsubscribeFeatureFlags) {
    setClaudeModAdmissionEnabled(featureFlags.isEnabled(flagKey));
    unsubscribeFeatureFlags = featureFlags.onSnapshotChanged((snapshot) => {
      setClaudeModAdmissionEnabled(snapshot.values[flagKey]);
    });
  }
  setClaudeModAdmissionLaunchProvider(helperLaunchProvider);
}
