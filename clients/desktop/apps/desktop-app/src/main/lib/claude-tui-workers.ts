import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { evaluateClaudeWorkerRuntimeWrite } from '@canopy/core-runtime/node/agent/hosting';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS } from '../canopy-runtime/daemon-claude-worker-runner-route';
import {
  CLAUDE_WORKER_PROVIDER_ROUTING_ENV,
  isClaudeWorkerAccountEnvKey,
} from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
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

/**
 * The configured "Maximum concurrent workers" (1-16), independent of whether
 * the retained Electron worker host is available. The shared worker budget
 * (CAN-9909 B4 Batch 2) uses this so daemon-hosted chat builds, where the
 * retained host is off, keep the user's limit for daemon-routed helpers.
 */
export function getConfiguredClaudeWorkerConcurrencyLimit(
  preferences: Pick<PreferencesData, 'workerConcurrencyLimit'> | null,
): number {
  const raw = preferences?.workerConcurrencyLimit;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(1, Math.min(16, Math.round(raw)));
  }
  return DEFAULT_WORKER_CONCURRENCY_LIMIT;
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

/**
 * CAN-9909 B4 Batch 2: whether core-daemon's Claude worker runner is available
 * on this host for eligible plugin-free / `settingSources: []` workers.
 */
export function isDaemonClaudeWorkerRunnerEnabled(): boolean {
  let os: ReturnType<typeof hostPlatformOperatingSystem>;
  try {
    os = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  if (!DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS[os]) {
    return false;
  }
  if (!evaluateClaudeWorkerRuntimeWrite(undefined, os).allowed) {
    return false;
  }
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key,
  );
}

export interface DaemonClaudeWorkerEligibilityInput {
  readonly settingSources?: readonly string[];
  readonly pluginSelections?: unknown;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly resumeSessionId?: string;
  readonly ledgerTools?: unknown;
  readonly pipelineAgentActions?: boolean;
  readonly launchEnvironment?: unknown;
  readonly onResultRejected?: unknown;
  readonly resultValidationSchema?: unknown;
  readonly permission?: {
    readonly tools?: readonly string[];
  };
  readonly projectId?: string;
  readonly worktreeId?: string;
  /** Launch env override; a profile override keeps the legacy path. */
  readonly claudeEnvOverride?: Readonly<Record<string, string>>;
  /**
   * The workspace terminal environment the legacy launch resolves its Claude
   * profile from (`CLAUDE_CONFIG_DIR`, `HOME`).
   */
  readonly profileEnvironment?: Readonly<Record<string, string | undefined>>;
}

const CLAUDE_HOME_KEYS = ['HOME', 'USERPROFILE'] as const;

/** Values for `key` under any spelling (Windows env names are case-blind). */
function envValuesFor(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): (string | undefined)[] {
  if (env === undefined) return [];
  const upper = key.toUpperCase();
  const values: (string | undefined)[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper) values.push(value);
  }
  return values;
}

const ROUTED_KEYS = new Set(
  CLAUDE_WORKER_PROVIDER_ROUTING_ENV.map((key) => key.toUpperCase()),
);

/**
 * True when the helper would run under the host's default Claude profile and
 * account, i.e. the daemon runner launches it with the same identity the
 * legacy path would. The daemon worker env is a closed allowlist that drops
 * every account/endpoint key (`isClaudeWorkerAccountEnvKey`, shared with the
 * launch builder) except the caller-routed ones it receives in the override.
 * Fail closed:
 * - an account key in the desktop process or workspace environment (any
 *   spelling, even empty) passes only when it is caller-routed and the
 *   override forwards the same value;
 * - an account key in the override passes only when it is caller-routed;
 * - `HOME`/`USERPROFILE` overrides, or workspace values other than the
 *   host's, keep the legacy path.
 */
function usesDefaultClaudeProfile(
  request: DaemonClaudeWorkerEligibilityInput,
): boolean {
  const override = request.claudeEnvOverride;
  const forwarded = (name: string, value: string | undefined): boolean =>
    ROUTED_KEYS.has(name.toUpperCase()) &&
    value !== undefined &&
    envValuesFor(override, name).includes(value);
  for (const [name] of Object.entries(override ?? {})) {
    if (
      isClaudeWorkerAccountEnvKey(name) &&
      !ROUTED_KEYS.has(name.toUpperCase())
    ) {
      return false;
    }
  }
  for (const source of [process.env, request.profileEnvironment ?? {}]) {
    for (const [name, value] of Object.entries(source)) {
      if (isClaudeWorkerAccountEnvKey(name) && !forwarded(name, value)) {
        return false;
      }
    }
  }
  for (const key of CLAUDE_HOME_KEYS) {
    if (envValuesFor(override, key).length > 0) return false;
    const host = process.env[key];
    if (
      envValuesFor(request.profileEnvironment, key).some(
        (value) => value !== undefined && value !== host,
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * True only when the worker request is eligible for B4's plugin-free,
 * `settingSources: []` daemon runner (keeping B3b plugin launches, resumes,
 * and pipeline-only main hooks on their existing paths).
 */
/**
 * CAN-9909 B4 Batch 2 gate for the HELPER switchover only (the daemon worker
 * lifecycle ops and the `workers:*` IPC cutover stay on). ON: core-daemon
 * reads transcripts through the owned-child addon's native ports (Darwin
 * `openAt`/`statAt`, Linux statx with STATX_BTIME, Windows handle-verified
 * root and stamp-checked reads; see core-daemon
 * `claude-worker-transcript-fs.ts`), so daemon-routed helpers settle with
 * usage, cost and transcript like the retained Electron worker. Where a host
 * cannot prove a birth time (a Linux file system without btime) or the addon
 * is missing, the reader fails closed rather than reading by path.
 */
export const DAEMON_CLAUDE_WORKER_HELPER_SWITCHOVER = true;

let helperSwitchoverOverride: boolean | undefined;

/** Tests only: force the helper switchover gate; `undefined` restores it. */
export function setDaemonClaudeWorkerHelperSwitchoverForTests(
  enabled: boolean | undefined,
): void {
  helperSwitchoverOverride = enabled;
}

function isDaemonClaudeWorkerHelperSwitchoverOn(): boolean {
  return helperSwitchoverOverride ?? DAEMON_CLAUDE_WORKER_HELPER_SWITCHOVER;
}

export function isEligibleForDaemonClaudeWorkerRunner(
  request: DaemonClaudeWorkerEligibilityInput,
): boolean {
  if (!isDaemonClaudeWorkerHelperSwitchoverOn()) {
    return false;
  }
  if (!isDaemonClaudeWorkerRunnerEnabled()) {
    return false;
  }
  if (
    !Array.isArray(request.settingSources) ||
    request.settingSources.length > 0
  ) {
    return false;
  }
  if (request.pluginSelections !== undefined) {
    return false;
  }
  if (
    request.mcpServers !== undefined &&
    Object.keys(request.mcpServers).length > 0
  ) {
    return false;
  }
  if (request.resumeSessionId !== undefined) {
    return false;
  }
  if (
    request.ledgerTools !== undefined ||
    request.pipelineAgentActions === true ||
    request.launchEnvironment !== undefined ||
    request.onResultRejected !== undefined ||
    request.resultValidationSchema !== undefined
  ) {
    return false;
  }
  const hasToolFreePermission =
    Array.isArray(request.permission?.tools) &&
    request.permission.tools.length === 0;
  const hasCheckoutScope =
    typeof request.projectId === 'string' &&
    request.projectId.length > 0 &&
    typeof request.worktreeId === 'string' &&
    request.worktreeId.length > 0;
  if (!hasToolFreePermission && !hasCheckoutScope) {
    return false;
  }
  return usesDefaultClaudeProfile(request);
}
