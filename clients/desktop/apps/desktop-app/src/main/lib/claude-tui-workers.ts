import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { evaluateClaudeWorkerRuntimeWrite } from '@canopy/core-runtime/node/agent/hosting';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { getFeatureFlagService } from '../feature-flags';

const DEFAULT_WORKER_CONCURRENCY_LIMIT = 5;

type ClaudeWorkerModePreferences = Pick<
  PreferencesData,
  'canopyBackgroundProcessesMode' | 'pipelinesMode'
>;
type EffectiveClaudeWorkerModePreferences<
  T extends ClaudeWorkerModePreferences,
> = Omit<T, keyof ClaudeWorkerModePreferences> & ClaudeWorkerModePreferences;

/**
 * CAN-9909 U1-min: a daemon-hosted build (compiled rows, never a runtime
 * opt-in) runs no Claude terminal workers: the daemon has no worker run
 * handler, so worker mode is off whenever chats route to the daemon.
 * CAN-9909 W-a1': core-daemon keeps every worker's runtime folder, so worker
 * mode is also off on a host where the worker runtime row does not name the
 * daemon (Electron main has no folder writer of its own). Either way helpers
 * and pipeline steps take the SDK path instead of reaching a refused write,
 * and the Workers list stays empty. With the compiled row on the daemon and
 * chats in process, workers stay on.
 */
export function isClaudeWorkerHostUnavailable(): boolean {
  return (
    selectAgentHostRoute() === 'daemon' ||
    !evaluateClaudeWorkerRuntimeWrite(undefined, hostPlatformOperatingSystem())
      .allowed
  );
}

export function isClaudeTuiWorkersEnabled(): boolean {
  if (isClaudeWorkerHostUnavailable()) return false;
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key,
  );
}

export function getEffectiveClaudeWorkerModePreferences<
  T extends ClaudeWorkerModePreferences,
>(preferences: T): EffectiveClaudeWorkerModePreferences<T> {
  if (isClaudeTuiWorkersEnabled()) {
    return preferences;
  }
  return {
    ...preferences,
    canopyBackgroundProcessesMode: 'canopy',
    pipelinesMode: 'canopy',
  };
}

/**
 * CAN-9909: a saved terminal mode displaced by storage ownership or chat
 * routing. A feature flag alone keeps the existing SDK behavior. The pipeline executor gets this as its host-only
 * `claudeWorkerStrictMcp` option, so the agent steps the worker would have
 * run keep its strict MCP boundary; no pipeline env carries it.
 */
export function isClaudePipelineWorkerTurnedOff(
  preferences: Pick<PreferencesData, 'pipelinesMode'>,
): boolean {
  return (
    preferences.pipelinesMode === 'terminal' && isClaudeWorkerHostUnavailable()
  );
}

export function getEffectiveClaudeWorkerConcurrencyLimit(
  preferences: Pick<PreferencesData, 'workerConcurrencyLimit'> | null,
): number {
  if (!isClaudeTuiWorkersEnabled()) {
    return 0;
  }
  return (
    preferences?.workerConcurrencyLimit ?? DEFAULT_WORKER_CONCURRENCY_LIMIT
  );
}
